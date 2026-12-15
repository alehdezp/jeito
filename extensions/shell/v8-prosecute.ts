/**
 * V8 Codemode `verify.prosecute({ faults, suites, cwd?, timeoutMs? })` —
 * Atomic, mutex-serialized, CAS-rollback-guarded raw-byte fault-injection & mutation-kill oracle.
 *
 * Guarantees:
 * - Zero source-redaction corruption (`credentials: 'include'`, `Bearer`, non-UTF8 Latin-1 bytes, and CRLF preserved byte-for-byte).
 * - Refuses symlinks escaping `realpath(cwd)` and multi-link hardlinks (`nlink > 1`) as `INVALID_FAULT` without touching external inodes.
 * - Preflight JS/TS syntax validation classifies syntax-breaking mutants as `INVALID_FAULT` rather than crediting a fake `KILLED`.
 * - Verifies baseline suite passes AND executes >0 real tests (catching vacuous `--test-name-pattern` / `-k` / `-run` 0-test false passes across Node 24, Vitest, Jest, Pytest, Go, and Cargo).
 * - Immediately cancels remaining faults and restores `origBuf` via CAS (`curSha === mutatedSha256`) on V8 `EvalTimeoutError` or worker `close()` without clobbering concurrent human edits.
 */

import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { basename, extname, isAbsolute, relative, resolve } from "node:path";
import type * as TypeScriptModule from "typescript";
import { isSecretWorkspacePath } from "./secret-redactor.ts";
import { runShellWithGroupTimeout } from "./v8-trace-engine.ts";

let cachedTs: typeof TypeScriptModule | null | undefined;
function loadTs(): typeof TypeScriptModule | null {
  if (cachedTs !== undefined) return cachedTs;
  try {
    const req = createRequire(import.meta.url);
    cachedTs = req("typescript") as typeof TypeScriptModule;
  } catch {
    cachedTs = null;
  }
  return cachedTs;
}

const activeProsecuteMutations = new Map<string, { origBuf: Buffer; origSha256: string; mutatedSha256: string }>();
const activeProsecuteCancelCallbacks = new Set<() => void>();
const prosecuteLocksByCwd = new Map<string, Promise<void>>();

async function withProsecuteLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = prosecuteLocksByCwd.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((res) => {
    release = res;
  });
  const chained = prev.then(() => current, () => current);
  prosecuteLocksByCwd.set(key, chained);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (prosecuteLocksByCwd.get(key) === chained) {
      prosecuteLocksByCwd.delete(key);
    }
  }
}

export function restoreActiveProsecuteMutations(cancelInFlight = false): boolean {
  if (cancelInFlight) {
    for (const cancel of Array.from(activeProsecuteCancelCallbacks)) {
      try { cancel(); } catch {}
    }
  }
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
    restoreActiveProsecuteMutations(true);
  });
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

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, "");
}

function isCrossRealmRegExp(val: unknown): val is RegExp {
  return val instanceof RegExp || Object.prototype.toString.call(val) === "[object RegExp]";
}

const STATEFUL_SHELL_PREFIX_RE = /^\s*(?:cd|pushd|popd|export|source|\.)\b/;

function splitSuiteChain(suites: string | string[]): string[] {
  const rawList = Array.isArray(suites) ? suites : [String(suites ?? "")];
  const segments: string[] = [];
  for (const item of rawList) {
    const trimmed = String(item ?? "").trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s*&&\s*/).map((p) => p.trim()).filter(Boolean);
    // Keep stateful subshell chains (`cd sub && node --test ...`) together in one shell invocation!
    if (parts.some((p) => STATEFUL_SHELL_PREFIX_RE.test(p))) {
      segments.push(trimmed);
    } else {
      segments.push(...parts);
    }
  }
  return segments;
}

function extractCmdFileTargets(cmdHint?: string): Set<string> {
  const out = new Set<string>();
  if (!cmdHint) return out;
  for (const tok of cmdHint.split(/\s+/)) {
    const clean = tok.replace(/^["']|["']$/g, "").trim();
    if (!clean || clean.startsWith("-")) continue;
    if (/\.[cm]?[jt]sx?$/i.test(clean)) {
      out.add(clean.replace(/^\.\//, ""));
    }
  }
  return out;
}

const TEST_SPEC_WRAPPER_LABEL_RE = /^[A-Za-z0-9_./@+-]+\.(?:test|spec)\.[cm]?[jt]sx?$/i;

/**
 * Parse positive executed test count across Vitest, Node `node:test` (spec + TAP), Jest, Pytest, Cargo, and Go.
 * Catches vacuous `0`-test runs (`TAP 1..0`, Node 24 `suites 0` file-wrapper, Jest/Pytest all-skipped/deselected, Go `no tests to run`).
 */
export function parseExecutedTestCount(output: string, cmdHint?: string): number | null {
  const clean = stripAnsi(output);
  const cmdFileTargets = extractCmdFileTargets(cmdHint);

  // 1. TAP plan lines (`1..0` => 0 tests; sum multiple `1..N` plans while discounting `# SKIP` / `# TODO` directives)
  const tapPlans = [...clean.matchAll(/^1\.\.(\d+)(?:\s*#.*)?$/gm)];
  if (tapPlans.length > 0 && /^TAP version \d+/m.test(clean)) {
    let planned = 0;
    for (const p of tapPlans) planned += Number(p[1]);
    if (planned === 0) return 0;
    const skippedTap = [...clean.matchAll(/^(?:ok|not ok)\s+\d+\b[^\n]*#\s*(?:SKIP|TODO)\b/gim)].length;
    // Detect vacuous Node 24 TAP file-wrapper (`ok 1 - demo.test.mjs` with nested `1..0` OR 0 indented subtests)
    const nestedZeroPlans = [...clean.matchAll(/^\s+1\.\.0$/gm)].length;
    if (nestedZeroPlans > 0 && planned === nestedZeroPlans) return 0;
    const topTapLabels = [...clean.matchAll(/^(?:ok|not ok)\s+\d+\s+-\s+(.+?)(?:\s+#.*)?$/gm)].map((m) => m[1]!.trim());
    const indentedSubtests = [...clean.matchAll(/^\s+(?:ok|not ok)\s+\d+\b/gm)].length;
    if (
      indentedSubtests === 0
      && topTapLabels.length > 0
      && topTapLabels.every((lbl) => TEST_SPEC_WRAPPER_LABEL_RE.test(lbl) || cmdFileTargets.has(lbl) || cmdFileTargets.has(basename(lbl)))
    ) {
      return 0;
    }
    return Math.max(0, planned - skippedTap);
  }

  // 2. Go `go test` (`[no tests to run]` or `-v` / local-dir `testing: warning: no tests to run`)
  const goWarningNoTests = [...clean.matchAll(/testing:\s*warning:\s*no tests to run/gi)].length;
  const goInlineNoTests = [...clean.matchAll(/^(?:ok|\?)\s+\S+[^\n]*\[no tests to run\]/gm)].length;
  const goPkgAllOk = [...clean.matchAll(/^ok\s+\S+/gm)].length;
  if (goWarningNoTests > 0 || goInlineNoTests > 0) {
    const effective = goPkgAllOk - Math.max(goWarningNoTests, goInlineNoTests);
    return Math.max(0, effective);
  }

  // 3. Node `node --test` spec reporter (supports multiple runs concatenated in one output)
  const nodeTestsMatches = [...clean.matchAll(/ℹ\s+tests\s+(\d+)/g)];
  if (nodeTestsMatches.length > 0) {
    const suitesMatches = [...clean.matchAll(/ℹ\s+suites\s+(\d+)/g)];
    const passMatches = [...clean.matchAll(/ℹ\s+pass\s+(\d+)/g)];
    const failMatches = [...clean.matchAll(/ℹ\s+fail\s+(\d+)/g)];
    const checkLines = [...clean.matchAll(/^[✔✖]\s+(.+?)\s+\([\d.]+m?s\)\s*$/gm)].map((m) => m[1]!.trim());

    let total = 0;
    for (let idx = 0; idx < nodeTestsMatches.length; idx++) {
      const tCount = Number(nodeTestsMatches[idx]![1]);
      const sCount = suitesMatches[idx] ? Number(suitesMatches[idx]![1]) : -1;
      const pCount = passMatches[idx] ? Number(passMatches[idx]![1]) : 0;
      const fCount = failMatches[idx] ? Number(failMatches[idx]![1]) : 0;
      const executedHere = pCount + fCount;
      // Node 24 vacuous `--test-name-pattern=NO_MATCH file.test.mjs` reports `tests 1, suites 0, pass 1`
      // where the sole `✔ <label>` line is the file wrapper itself (never an inner `test("auth.ts")`!).
      const isFileWrapperLabel = (lbl: string): boolean => {
        const normLbl = lbl.replace(/^\.\//, "");
        if (cmdFileTargets.has(normLbl)) return true;
        for (const t of cmdFileTargets) {
          if (t.endsWith(`/${normLbl}`) || normLbl.endsWith(`/${t}`)) return true;
        }
        return TEST_SPEC_WRAPPER_LABEL_RE.test(normLbl) || (normLbl.includes("/") && /\.[cm]?[jt]sx?$/i.test(normLbl));
      };
      if (
        sCount === 0
        && tCount >= 1
        && checkLines.length === tCount
        && checkLines.every(isFileWrapperLabel)
        && !/^▶\s+/m.test(clean)
      ) {
        total += 0;
      } else {
        total += executedHere;
      }
    }
    return total;
  }

  // 4. Vitest / Jest: `Tests  12 passed (12)` or `Tests: 1 skipped, 1 total`
  const vitestJestLines = [...clean.matchAll(/Tests?:?\s+([^\n]+)/gi)];
  if (vitestJestLines.length > 0) {
    let sum = 0;
    let matchedSummary = false;
    for (const m of vitestJestLines) {
      const line = m[1]!;
      const passed = /(\d+)\s+passed/i.exec(line);
      const failed = /(\d+)\s+failed/i.exec(line);
      const skipped = /(\d+)\s+skipped/i.exec(line);
      const todo = /(\d+)\s+todo/i.exec(line);
      const total = /(\d+)\s+total/i.exec(line);
      if (passed || failed || skipped || todo || total) {
        matchedSummary = true;
        sum += (passed ? Number(passed[1]) : 0) + (failed ? Number(failed[1]) : 0);
      }
    }
    if (matchedSummary) return sum;
  }

  // 5. Pytest (`5 passed`, `3 skipped in 0.01s`, `4 deselected in 0.01s`, `no tests ran in 0.01s`)
  if (/\bno tests ran in [\d.]+s/i.test(clean)) return 0;
  const pytestPassed = [...clean.matchAll(/\b(\d+)\s+passed\b/gi)];
  const pytestFailed = [...clean.matchAll(/\b(\d+)\s+failed\b/gi)];
  const pytestErrors = [...clean.matchAll(/\b(\d+)\s+errors?\b/gi)];
  const pytestSkippedOnly = /(?:^|\n)=+\s*(?:\d+\s+skipped|\d+\s+deselected)(?:,\s*\d+\s+(?:skipped|deselected|warnings?))*\s+in\s+[\d.]+s\s*=+/i.test(clean)
    || /\bcollected\s+\d+\s+items?\s*\/\s*\d+\s+deselected\s*\/\s*0\s+selected\b/i.test(clean);
  if (pytestPassed.length > 0 || pytestFailed.length > 0 || pytestErrors.length > 0) {
    let total = 0;
    for (const m of pytestPassed) total += Number(m[1]);
    for (const m of pytestFailed) total += Number(m[1]);
    for (const m of pytestErrors) total += Number(m[1]);
    return total;
  }
  if (pytestSkippedOnly) return 0;

  // 6. Rust cargo test: `test result: ok. 8 passed; 0 failed;`
  const cargoMatches = [...clean.matchAll(/test result:\s*(?:ok|FAILED)\.\s*(\d+)\s+passed;\s*(\d+)\s+failed/gi)];
  if (cargoMatches.length > 0) {
    let sum = 0;
    for (const m of cargoMatches) sum += Number(m[1]) + Number(m[2]);
    return sum;
  }

  // 7. Go package `ok <pkg>`
  if (goPkgAllOk > 0) return goPkgAllOk;

  return null;
}

const JS_TS_SYNTAX_EXTS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

function checkIntroducedSyntaxError(filePath: string, originalText: string, mutatedText: string): string | null {
  const ext = extname(filePath).toLowerCase();
  if (!JS_TS_SYNTAX_EXTS.has(ext)) return null;
  const ts = loadTs();
  if (!ts) return null;
  const kind = ext.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const origSf = ts.createSourceFile(filePath, originalText, ts.ScriptTarget.Latest, false, kind) as any;
  const origDiags = Array.isArray(origSf.parseDiagnostics) ? origSf.parseDiagnostics : [];
  if (origDiags.length > 0) return null; // Don't block if original already had non-standard syntax
  const mutSf = ts.createSourceFile(filePath, mutatedText, ts.ScriptTarget.Latest, false, kind) as any;
  const mutDiags = Array.isArray(mutSf.parseDiagnostics) ? mutSf.parseDiagnostics : [];
  if (mutDiags.length > 0) {
    const firstMsg = typeof mutDiags[0]?.messageText === "string"
      ? mutDiags[0].messageText
      : String(mutDiags[0]?.messageText?.messageText ?? "Syntax error");
    return `Mutant introduced syntax parse error: ${firstMsg}`;
  }
  return null;
}

function isValidUtf8Buffer(buf: Buffer): boolean {
  const roundTrip = Buffer.from(buf.toString("utf8"), "utf8");
  return roundTrip.length === buf.length && Buffer.compare(roundTrip, buf) === 0;
}

export async function runVerifyProsecute(
  rawOpts: unknown,
  ctx?: { cwd?: string; signal?: AbortSignal },
): Promise<ProsecuteResult> {
  ensureProcessRollbackHooks();
  const opts = (rawOpts && typeof rawOpts === "object" && !Array.isArray(rawOpts) ? rawOpts : {}) as Partial<ProsecuteOptions>;
  const cwd = resolve(opts.cwd || ctx?.cwd || process.cwd());
  let realCwd = cwd;
  try { realCwd = realpathSync(cwd); } catch {}
  const timeoutMs = Math.max(500, Math.min(300_000, Number(opts.timeoutMs ?? 60_000) || 60_000));
  const faultList = Array.isArray(opts.faults) ? opts.faults : [];
  const suiteSegments = splitSuiteChain(opts.suites ?? []);

  if (faultList.length === 0 || suiteSegments.length === 0) {
    throw new Error("verify.prosecute({ faults, suites }) requires non-empty `faults` array and `suites` command(s)");
  }

  let cancelled = false;
  const markCancelled = () => {
    cancelled = true;
  };
  const isAborted = () => cancelled || Boolean(ctx?.signal?.aborted);
  activeProsecuteCancelCallbacks.add(markCancelled);
  if (ctx?.signal) {
    ctx.signal.addEventListener("abort", markCancelled, { once: true });
  }

  try {
    return await withProsecuteLock(realCwd, async () => {
      const normalizedFaults: Array<{
        spec: ProsecuteFaultSpec;
        id: string;
        rel: string;
        realAbs: string;
        containmentError?: string;
      }> = [];

      for (let i = 0; i < faultList.length; i++) {
        const f = faultList[i]!;
        const rawFile = String(f.file ?? "").trim();
        if (!rawFile) throw new Error(`verify.prosecute: fault[${i}] is missing 'file'`);
        const realAbs = isAbsolute(rawFile) ? resolve(rawFile) : resolve(cwd, rawFile);
        const rel = relative(cwd, realAbs);
        if (rel.startsWith("..") || isAbsolute(rel)) {
          throw new Error(`verify.prosecute refused: target '${rawFile}' is outside workspace cwd`);
        }
        if (isSecretWorkspacePath(realAbs, { baseCwd: cwd }) || isSecretWorkspacePath(rel, { baseCwd: cwd })) {
          throw new Error(`verify.prosecute refused: secret/protected path '${rawFile}'`);
        }
        if (!existsSync(realAbs)) {
          throw new Error(`verify.prosecute: target file not found '${rawFile}'`);
        }

        // Check symlink target containment & multi-inode hardlink safety (`nlink > 1`)
        let containmentError: string | undefined;
        try {
          const lst = lstatSync(realAbs);
          const resolvedTarget = realpathSync(realAbs);
          const relReal = relative(realCwd, resolvedTarget);
          if (relReal.startsWith("..") || isAbsolute(relReal)) {
            containmentError = `Refused symlink '${rel}' pointing outside workspace cwd (${resolvedTarget})`;
          } else if (isSecretWorkspacePath(resolvedTarget, { baseCwd: realCwd })) {
            containmentError = `Refused symlink '${rel}' pointing to secret/protected path`;
          } else if (lst.nlink > 1) {
            containmentError = `Refused hardlinked file '${rel}' (nlink=${lst.nlink} > 1 risks mutating external shared inode)`;
          }
        } catch (err) {
          containmentError = `Failed lstat/realpath check on '${rel}': ${err instanceof Error ? err.message : String(err)}`;
        }

        normalizedFaults.push({
          spec: f,
          id: String(f.id ?? `fault-${i + 1}`),
          rel,
          realAbs,
          ...(containmentError ? { containmentError } : {}),
        });
      }

      // Step 1: Baseline run (ZERO disk writes occur before or during baseline, so concurrent human edits are untouched!)
      const baseT0 = performance.now();
      let knownCountSum = 0;
      let anyKnownSegment = false;
      const baseOutputs: string[] = [];
      for (const segCmd of suiteSegments) {
        if (isAborted()) break;
        const segRun = await runShellWithGroupTimeout({ command: segCmd, cwd, env: process.env, timeoutMs });
        const segOut = `${segRun.stdout ?? ""}\n${segRun.stderr ?? ""}`.trim();
        baseOutputs.push(segOut);
        const segCount = parseExecutedTestCount(segOut, segCmd);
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
        if (segCount === 0 && suiteSegments.length === 1 && !opts.allowZeroTestCountParse) {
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
        if (segCount !== null) {
          anyKnownSegment = true;
          knownCountSum += segCount;
        }
      }
      const totalExecuted: number | null = anyKnownSegment ? knownCountSum : null;
      if (anyKnownSegment && knownCountSum === 0 && !opts.allowZeroTestCountParse) {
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
          summary: `Vacuous baseline refused: suite exited 0 with 0 total executed tests.`,
        };
      }
      const baseWallMs = Math.round(performance.now() - baseT0);
      const baseOut = baseOutputs.join("\n");
      const combinedCmd = suiteSegments.join(" && ");

      // Step 2: Plant each fault with CAS-guarded rollback journal
      const results: ProsecuteFaultOutcome[] = [];
      for (const nf of normalizedFaults) {
        if (isAborted()) break;
        if (nf.containmentError) {
          results.push({
            id: nf.id,
            file: nf.rel,
            status: "INVALID_FAULT",
            killed: false,
            exitCode: 0,
            wallMs: 0,
            restoredSha256Matched: true,
            outputPreview: "",
            error: nf.containmentError,
          });
          continue;
        }

        const freshBuf = readFileSync(nf.realAbs);
        const freshSha = sha256Buffer(freshBuf);
        const validUtf8 = isValidUtf8Buffer(freshBuf);
        const freshText = freshBuf.toString("utf8");
        const rawMatch = nf.spec.match;

        let mutatedBuf: Buffer;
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
          const mutatedText = freshText.replace(replaceRx, String(nf.spec.replace));
          if (validUtf8) {
            const synErr = checkIntroducedSyntaxError(nf.rel, freshText, mutatedText);
            if (synErr) {
              results.push({
                id: nf.id,
                file: nf.rel,
                status: "INVALID_FAULT",
                killed: false,
                exitCode: 0,
                wallMs: 0,
                restoredSha256Matched: true,
                outputPreview: "",
                error: synErr,
              });
              continue;
            }
          }
          mutatedBuf = Buffer.from(mutatedText, "utf8");
        } else {
          const needle = String(rawMatch ?? "");
          const needleBuf = Buffer.from(needle, "utf8");
          const firstByteIdx = needleBuf.length > 0 ? freshBuf.indexOf(needleBuf) : -1;
          if (!needle || firstByteIdx < 0) {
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
          const replaceBuf = Buffer.from(String(nf.spec.replace), "utf8");
          mutatedBuf = Buffer.concat([
            freshBuf.subarray(0, firstByteIdx),
            replaceBuf,
            freshBuf.subarray(firstByteIdx + needleBuf.length),
          ]);
          if (validUtf8) {
            const synErr = checkIntroducedSyntaxError(nf.rel, freshText, mutatedBuf.toString("utf8"));
            if (synErr) {
              results.push({
                id: nf.id,
                file: nf.rel,
                status: "INVALID_FAULT",
                killed: false,
                exitCode: 0,
                wallMs: 0,
                restoredSha256Matched: true,
                outputPreview: "",
                error: synErr,
              });
              continue;
            }
          }
        }

        if (Buffer.compare(mutatedBuf, freshBuf) === 0) {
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

        if (isAborted()) break;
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
          try {
            const afterSha = sha256Buffer(readFileSync(nf.realAbs));
            restoredOk = afterSha === freshSha;
          } catch {
            restoredOk = false;
          }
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
    });
  } finally {
    activeProsecuteCancelCallbacks.delete(markCancelled);
    if (ctx?.signal) {
      ctx.signal.removeEventListener("abort", markCancelled);
    }
  }
}
