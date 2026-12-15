// Shell owns waiting, asymmetric I/O guards, 42KB ACP-safe Evidence packing, lib.* lenses,
// 1:1 TypeScript stripping, prelude helpers, and Node 24 / Python 3 Unix-socket bridge dispatch;
// Pi owns native QuickJS parsing and evaluation.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import ts from "typescript";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, cpSync, createReadStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { CODEMODE_FOREGROUND_WAIT_SECONDS, resolveEffectiveCwd } from "./shell-session.ts";
import { applyCodemodePatchBodyWithMeta, buildFailureFooter, clipLongErrorSourceLines, codemodePatchCellId, computeCellHash, expandCodemodeIncludes, expandCodemodePatch, expandCodemodePatchWithMeta, extractCodemodeOptions, formatNumberedCellExcerpt, formatPatchErrorContext, stripOuterFence, validatePatchedJsTsSyntax, type TouchedPatchHunk } from "./codemode-patch.ts";
import { V8ReplClient } from "./v8-repl-client.ts";
import { buildLiveSessionSnapshot, createSubCallLspCollector, createSubCallVerifyCollector, createV8ReplHostToolHandler, formatV8ReplResult, registerUserLibDispatcher, type SubCallLspCollector, type SubCallVerifyCollector } from "./codemode-v8-host.ts";
import { transpileCodemodeRawLiterals } from "./codemode-raw-literals.ts";
import { normalizeCodemodeArgs, normalizeEditArgs, normalizeJobsArgs } from "./intent-normalizer.ts";
import { evaluateProbe, loadSavedProbes, normalizeProbeCallArgs, removeContinuousProbe, runSavedProbes, saveContinuousProbe } from "./codemode-resilient-loader.ts";
import { handleS1LocalFallbackOp } from "./codemode-s1-fallback.ts";
import {
  executeCouncilReaudit,
  executeCouncilTalk,
  executeIntentBet,
  executeIntentDisagree,
  executeIntentPin,
  executeIntentPoke,
  executeIntentSpar,
  executeIntentSubgoal,
  executeIntentTree,
  executeTeamEvict,
  executeTeamMarkFailure,
  executeTeamPrepareAssignment,
  executeTeamRoster,
  extractSessionIntentSpine,
} from "./codemode-council.ts";
import {
  buildEgoSpaceMethodSource,
  buildEgoTabMethodSource,
  detectEgoBrowserBin,
  getEgoState,
  resetEgoState,
  runEgoAct,
  runEgoActSequence,
  runEgoBaselineLock,
  runEgoBrowser,
  runEgoCaptureStrip,
  runEgoCompare,
  runEgoInspect,
  runEgoLockBaseline,
  runEgoSnapshot,
  runEgoTabAudit,
  runEgoTabGoto,
  runEgoTabEval,
  runEgoTabClickText,
  runEgoTabFillReact,
  runEgoVisualDiff,
  runEgoXray,
} from "./codemode-ego.ts";
import { runLabBisect, runLabCompare, runPatchLspOverlay } from "./v8-lab-ops.ts";
import { formatWorkspaceLibsHint, saveWorkspaceTool } from "./codemode-ws-libs.ts";
import { runDiffSemantics, verifyDiffSemantics } from "./codemode-diff-semantics.ts";
import { runProbeXray } from "./codemode-xray.ts";
import { runProbeWhy } from "./codemode-whyline.ts";
import { runChronosSchedule, type ChronosScheduleOptions } from "./codemode-schedule.ts";
import {
  assertSafeWorkspaceWritePath,
  editProbeDraft,
  formatProbeGraduateHint,
  normalizeProbeDraftId,
  promoteProbeDraft,
  resolvePackageTestRunner,
  runProbeFuzz,
  runProbeMatrix,
  runProbeTest,
  runVerifyPerturb,
  saveProbeDraft,
} from "./codemode-probe.ts";
import { runTrace, runTraceDiff } from "./v8-trace-engine.ts";
import { runVerifyProsecute } from "./v8-prosecute-and-journey.ts";
import { defaultSessionsRoot, digestSession, extractSessionErrors, listSessions, liveSessions, peekSession, readSessionTurns, xraySession } from "./codemode-sessions.ts";
import { containsHarnessRedactedSentinel, countHarnessRedactedSentinels, isDotGitInternalPath, isRestrictedReadOnlyContext, isSecretWorkspacePath, isSensitiveKeyName, isSensitiveSystemPath, redactSecretsText, redactSecretsValue, redactSourceSafeSecretsText } from "./secret-redactor.ts";
import { getLabDiff, getLabStatus, isLabCwdSpec, listLabs, promoteLabAsync, resetLab, resolveLabSessionId, syncLabAsync } from "./lab-workspace.ts";
import { buildLabClientJsSnippet, buildOrganPreludeRegexes } from "./organ-contracts.ts";

let _lazyDeltaModPromise: Promise<typeof import("./codemode-delta.ts")> | null = null;
function loadDeltaMod(): Promise<typeof import("./codemode-delta.ts")> {
  return (_lazyDeltaModPromise ??= import("./codemode-delta.ts"));
}

const DOT_GIT_SEGMENT_RE = /(?:^|[\\/])\.git(?:[\\/]|$)/;
const RESILIENT_REGISTER_URL = new URL("./codemode-resilient-register.ts", import.meta.url).href;

function listRegisteredGitWorktrees(baseReal: string): string[] {
  try {
    const raw = execFileSync("git", ["-C", baseReal, "worktree", "list", "--porcelain"], {
      encoding: "utf8",
      timeout: 2_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const out: string[] = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.startsWith("worktree ")) continue;
      const wtPath = line.slice("worktree ".length).trim();
      if (!wtPath) continue;
      try {
        out.push(realpathSync(wtPath));
      } catch {}
    }
    return out;
  } catch {
    return [];
  }
}

function isForbiddenSecretDir(absPath: string): boolean {
  const norm = absPath.replace(/\\/g, "/");
  if (isSecretWorkspacePath(norm)) return true;
  if (/(?:^|\/)(?:\.ssh|\.aws|\.gnupg|\.env(?:\.[^/]+)?)(?:\/|$)/i.test(norm)) return true;
  return false;
}

export function resolveContainedSubCwd(
  requestedCwd: unknown,
  baseCwd?: string,
  opts?: { restricted?: boolean; readOnly?: boolean; ctx?: any; activeTools?: unknown },
): string {
  const expandHome = (raw: string): string => {
    const t = raw.trim();
    if (t === "~") return homedir();
    if (t.startsWith("~/") || t.startsWith("~\\")) return join(homedir(), t.slice(2));
    if (t.startsWith("$HOME/") || t.startsWith("$HOME\\")) return join(homedir(), t.slice(6));
    if (t.startsWith("${HOME}/") || t.startsWith("${HOME}\\")) return join(homedir(), t.slice(8));
    return t;
  };
  const baseResolved = resolve(baseCwd ? expandHome(baseCwd) : process.cwd());
  let baseReal: string;
  try {
    baseReal = realpathSync(baseResolved);
  } catch {
    baseReal = baseResolved;
  }
  if (requestedCwd === undefined || requestedCwd === null || String(requestedCwd).trim() === "") {
    return baseReal;
  }
  const reqStr = expandHome(String(requestedCwd));
  const candidate = isAbsolute(reqStr) ? resolve(reqStr) : resolve(baseReal, reqStr);
  if (DOT_GIT_SEGMENT_RE.test(candidate) || isForbiddenSecretDir(candidate)) {
    throw new Error(`Refused cwd inside forbidden .git or secret path: ${reqStr}`);
  }
  if (isSensitiveSystemPath(candidate)) {
    throw new Error(`Refused cwd outside workspace (sensitive system path): ${reqStr}`);
  }
  if (!existsSync(candidate)) {
    throw new Error(`Refused cwd outside workspace or missing: ${reqStr}`);
  }
  const candidateReal = realpathSync(candidate);
  if (DOT_GIT_SEGMENT_RE.test(candidateReal) || isForbiddenSecretDir(candidateReal)) {
    throw new Error(`Refused cwd inside forbidden .git or secret path: ${reqStr}`);
  }
  if (isSensitiveSystemPath(candidateReal)) {
    throw new Error(`Refused cwd outside workspace (sensitive system path): ${reqStr}`);
  }
  const restricted = typeof opts?.restricted === "boolean"
    ? opts.restricted
    : (typeof opts?.readOnly === "boolean"
      ? opts.readOnly
      : isRestrictedReadOnlyContext(opts?.ctx ?? opts, opts?.activeTools));
  if (!restricted) {
    return candidateReal;
  }
  const prefix = baseReal.endsWith(sep) ? baseReal : `${baseReal}${sep}`;
  if (candidateReal === baseReal || candidateReal.startsWith(prefix)) {
    return candidateReal;
  }
  const registeredWorktrees = listRegisteredGitWorktrees(baseReal);
  for (const wtReal of registeredWorktrees) {
    const wtPrefix = wtReal.endsWith(sep) ? wtReal : `${wtReal}${sep}`;
    if (candidateReal === wtReal || candidateReal.startsWith(wtPrefix)) {
      return candidateReal;
    }
  }
  throw new Error(`Refused cwd outside workspace: ${reqStr}`);
}

// ---------------------------------------------------------------------------
// Zone 5 Helpers: Chronos Schedule Normalization, Strike-2 [WHYLINE], & tx.fork Preview/Discriminate
// ---------------------------------------------------------------------------

const VERIFY_TEST_WRAPPED_SYM = Symbol.for("jeito.verifyTestWrapped.v1");
const FAULT_STRIKE_MAX_KEYS = 256;
const faultStrikeMap = new Map<string, { count: number; lastAt: number }>();

function parseScheduleArg(
  rawSchedule: unknown,
  rawObj: Record<string, unknown> = {},
): Omit<ChronosScheduleOptions, "cwd"> {
  const obj = rawSchedule && typeof rawSchedule === "object" && !Array.isArray(rawSchedule)
    ? (rawSchedule as Record<string, unknown>)
    : {};
  const explicitSeed = typeof rawSchedule === "string" && rawSchedule.trim()
    ? rawSchedule.trim()
    : (typeof obj.seed === "string" && obj.seed.trim() ? obj.seed.trim() : (typeof rawObj.seed === "string" && rawObj.seed.trim() ? rawObj.seed.trim() : undefined));
  const schedules = typeof obj.schedules === "number"
    ? obj.schedules
    : (typeof rawObj.schedules === "number" ? rawObj.schedules : (explicitSeed ? 1 : 16));
  const actors = typeof obj.actors === "number"
    ? obj.actors
    : (typeof rawObj.actors === "number" ? rawObj.actors : 1);
  const faults = Array.isArray(obj.faults)
    ? obj.faults.map(String)
    : (Array.isArray(rawObj.faults) ? rawObj.faults.map(String) : undefined);
  const asyncPct = typeof obj.asyncPct === "boolean"
    ? obj.asyncPct
    : (typeof rawObj.asyncPct === "boolean" ? rawObj.asyncPct : undefined);
  const stallThresholdMs = typeof obj.stallThresholdMs === "number"
    ? obj.stallThresholdMs
    : (typeof rawObj.stallThresholdMs === "number" ? rawObj.stallThresholdMs : undefined);
  const timeoutMs = typeof obj.timeoutMs === "number"
    ? obj.timeoutMs
    : (typeof rawObj.timeoutMs === "number" ? rawObj.timeoutMs : undefined);
  const perScheduleTimeoutMs = typeof obj.perScheduleTimeoutMs === "number"
    ? obj.perScheduleTimeoutMs
    : (typeof rawObj.perScheduleTimeoutMs === "number" ? rawObj.perScheduleTimeoutMs : undefined);
  const actorTimeoutMs = typeof obj.actorTimeoutMs === "number"
    ? obj.actorTimeoutMs
    : (typeof rawObj.actorTimeoutMs === "number" ? rawObj.actorTimeoutMs : undefined);
  return {
    schedules,
    actors,
    ...(explicitSeed ? { seed: explicitSeed } : {}),
    ...(faults ? { faults } : {}),
    ...(asyncPct !== undefined ? { asyncPct } : {}),
    ...(stallThresholdMs !== undefined ? { stallThresholdMs } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(perScheduleTimeoutMs !== undefined ? { perScheduleTimeoutMs } : {}),
    ...(actorTimeoutMs !== undefined ? { actorTimeoutMs } : {}),
  };
}

function runStandaloneShellCmd(
  command: string,
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ ok: boolean; exitCode: number | null; output: string; timedOut: boolean }> {
  return new Promise((resolvePromise) => {
    const child = spawn("/bin/sh", ["-c", command], {
      cwd,
      env: process.env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let timedOut = false;
    let settled = false;
    const MAX = 64 * 1024;
    const onData = (buf: Buffer) => {
      if (out.length < MAX) out += buf.toString("utf8");
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    const killTree = () => {
      if (typeof child.pid === "number") {
        try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch {} }
      }
    };
    const timer = setTimeout(() => { timedOut = true; killTree(); }, Math.max(500, timeoutMs || 15_000));
    const onAbort = () => { timedOut = true; killTree(); };
    signal?.addEventListener("abort", onAbort, { once: true });
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolvePromise({ ok: !timedOut && code === 0, exitCode: code, output: stripAnsiSgr(out), timedOut });
    };
    child.on("close", (code) => finish(code));
    child.on("error", (err) => {
      out += `\n${err instanceof Error ? err.message : String(err)}`;
      finish(1);
    });
  });
}

function strikeSessionKey(ctx: any): string {
  return String(ctx?.sessionManager?.getSessionId?.() || ctx?.codemodeStateDir || "default");
}

async function trackFaultStrikeAndMaybeWhyline(params: {
  sessionKey: string;
  cwd: string;
  fingerprint: string;
  ok: boolean;
  cmd?: string;
  attachWhyline?: boolean;
  signal?: AbortSignal;
}): Promise<{ strikeCount: number; whyline?: unknown; banner?: string }> {
  const key = `${params.sessionKey}|${params.cwd}|${params.fingerprint}`;
  if (params.ok) {
    faultStrikeMap.delete(key);
    return { strikeCount: 0 };
  }
  const prev = faultStrikeMap.get(key);
  const count = (prev?.count ?? 0) + 1;
  faultStrikeMap.set(key, { count, lastAt: Date.now() });
  if (faultStrikeMap.size > FAULT_STRIKE_MAX_KEYS) {
    const oldest = faultStrikeMap.keys().next().value;
    if (oldest !== undefined) faultStrikeMap.delete(oldest);
  }
  if (count < 2 || params.attachWhyline === false || !params.cmd) {
    return { strikeCount: count };
  }
  try {
    const whyRes = await runProbeWhy(
      { cmd: params.cmd, cwd: params.cwd, baseRef: "HEAD", timeoutMs: 3_000 },
      { cwd: params.cwd, signal: params.signal },
    );
    const rawSummary = String(whyRes?.summary || whyRes?.error || "").trim();
    const lines = rawSummary
      ? rawSummary.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 4)
      : ["no causal branch divergence found against HEAD"];
    const banner = `[WHYLINE] (strike ${count}) ${lines.join("\n  ")}`;
    return { strikeCount: count, whyline: whyRes, banner };
  } catch {
    return { strikeCount: count };
  }
}

function rewriteRelativeSpecifiersForTemp(code: string, nearDir: string): string {
  const toUrl = (spec: string) => {
    const abs = resolve(nearDir, spec);
    return `file://${abs.replace(/\\/g, "/")}`;
  };
  return code
    .replace(/(\bfrom\s+["'])(\.\.?\/[^"']+)(["'])/g, (_m, a, spec, b) => `${a}${toUrl(spec)}${b}`)
    .replace(/(\bimport\s*\(\s*["'])(\.\.?\/[^"']+)(["']\s*\))/g, (_m, a, spec, b) => `${a}${toUrl(spec)}${b}`);
}

async function executeProbeTestEnhanced(
  bridge: Map<string, CodemodeBridgeHandler>,
  args: any,
  ctx: any,
  signal: AbortSignal | undefined,
  fallbackCwd?: string,
  restricted?: boolean,
): Promise<any> {
  const isRestricted = restricted ?? isRestrictedReadOnlyContext(ctx);
  const safeCwd = resolveContainedSubCwd(args?.cwd, ctx?.cwd ?? fallbackCwd, { restricted: isRestricted, ctx });
  const code = String(args?.code ?? "");
  const testPath = typeof args?.path === "string" && args.path.trim() ? args.path.trim() : undefined;
  const near = typeof args?.near === "string" ? args.near : undefined;
  const project = typeof args?.project === "string" && args.project.trim() ? args.project.trim() : undefined;
  const payload = {
    id: typeof args?.id === "string" ? args.id : undefined,
    code,
    ...(testPath ? { path: testPath } : {}),
    near,
    baseDiff: typeof args?.baseDiff === "boolean" ? args.baseDiff : undefined,
    runner: typeof args?.runner === "string" ? args.runner : undefined,
    ...(project ? { project } : {}),
    command: typeof args?.command === "string" ? args.command : undefined,
    timeoutMs: typeof args?.timeoutMs === "number" ? args.timeoutMs : undefined,
    nodeLoaderUrl: RESILIENT_REGISTER_URL,
    cwd: safeCwd,
    restricted: isRestricted,
  };
  const worldHandler = bridge.get("world.probeTest");
  const hasCompoundNear = Boolean(near && /\.(?:browser|integration|e2e|unit|component|node|dom|ssr|api|contract|smoke|perf)\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(near));
  const isPythonProbe = Boolean(
    (testPath && testPath.endsWith(".py"))
    || (near && near.endsWith(".py"))
    || args?.runner === "unittest"
    || args?.runner === "pytest"
    || /^\s*(?:import\s+(?:pytest|unittest)|from\s+(?:pytest|unittest)\b|def\s+test_|class\s+Test\w*\s*\()/m.test(code),
  );
  const preferLocalProbeRunner = Boolean(testPath || hasCompoundNear || project || isPythonProbe);
  let res: any = (!preferLocalProbeRunner && typeof worldHandler === "function")
    ? await worldHandler(payload, ctx, signal)
    : await runProbeTest(payload as any, signal);

  if (res && typeof res === "object") {
    const wtObj = res.worktree && typeof res.worktree === "object"
      ? { ...res.worktree, passed: typeof res.worktree.passed === "boolean" ? res.worktree.passed : Boolean(res.worktree.ok) }
      : undefined;
    const headObj = res.head && typeof res.head === "object"
      ? { ...res.head, passed: typeof res.head.passed === "boolean" ? res.head.passed : Boolean(res.head.ok) }
      : undefined;
    const worktreePassed = wtObj ? wtObj.passed : Boolean(res.ok);
    res = {
      ...res,
      ...(wtObj ? { worktree: wtObj } : {}),
      ...(headObj ? { head: headObj, basePassed: headObj.passed } : {}),
      worktreePassed,
    };
  }

  if (args?.schedule) {
    const schedOpts = parseScheduleArg(args.schedule, args && typeof args === "object" ? args : {});
    const schedRes = await runChronosSchedule({
      testCode: code,
      testNear: near,
      cwd: safeCwd,
      ...schedOpts,
    });
    const mergedOk = Boolean(res?.ok !== false) && schedRes.ok;
    res = {
      ...(res && typeof res === "object" ? res : {}),
      ok: mergedOk,
      schedule: schedRes,
      text: [res?.text || res?.summary, schedRes.text].filter(Boolean).join("\n"),
    };
  }

  const fp = near
    ? `probe.test:${near}:${createHash("sha256").update(code).digest("hex").slice(0, 8)}`
    : `probe.test:${createHash("sha256").update(code).digest("hex").slice(0, 12)}`;
  const sKey = strikeSessionKey(ctx);
  if (res && res.ok === true) {
    await trackFaultStrikeAndMaybeWhyline({ sessionKey: sKey, cwd: safeCwd, fingerprint: fp, ok: true });
    return res;
  }

  let tmpPath: string | undefined;
  let cmdForWhy: string | undefined;
  if (code.trim() && args?.whyline !== false) {
    const prevCount = faultStrikeMap.get(`${sKey}|${safeCwd}|${fp}`)?.count ?? 0;
    if (prevCount + 1 >= 2) {
      // Run raw-Node Whyline ONLY when the resolved runner is plain "node" (no explicit command template)
      const baseDir = near ? resolve(safeCwd, dirname(near)) : safeCwd;
      const resolvedPkgRunner = payload.command
        ? "custom"
        : (typeof res?.runner === "string" && res.runner
          ? res.runner
          : resolvePackageTestRunner(code, near, baseDir, safeCwd, payload.runner as any).runner);
      if (resolvedPkgRunner === "node") {
        const rewritten = near ? rewriteRelativeSpecifiersForTemp(code, baseDir) : code;
        const nearExt = near ? extname(near).toLowerCase() : "";
        const whyExt = nearExt === ".tsx" || nearExt === ".jsx" || nearExt === ".ts" || nearExt === ".mts"
          ? nearExt
          : ".mjs";
        tmpPath = join(tmpdir(), `jeito-why-probe-${randomUUID().slice(0, 8)}${whyExt}`);
        writeFileSync(tmpPath, rewritten, { encoding: "utf8", mode: 0o600 });
        const usesNodeTest = /\bfrom\s+["']node:test["']|\brequire\(["']node:test["']\)/.test(rewritten);
        const needsLoader = whyExt === ".tsx" || whyExt === ".jsx" || whyExt === ".ts" || whyExt === ".mts" || existsSync(join(safeCwd, "tsconfig.json"));
        const loaderPart = needsLoader ? `--import ${JSON.stringify(RESILIENT_REGISTER_URL)} ` : "";
        const whyTsFlag = process.allowedNodeEnvironmentFlags.has("--experimental-transform-types")
          ? "--experimental-transform-types"
          : "--experimental-strip-types";
        cmdForWhy = `${JSON.stringify(process.execPath)} --no-warnings ${whyTsFlag} ${loaderPart}${usesNodeTest ? "--test " : ""}${JSON.stringify(tmpPath)}`;
      }
    }
  }
  try {
    const strike = await trackFaultStrikeAndMaybeWhyline({
      sessionKey: sKey,
      cwd: safeCwd,
      fingerprint: fp,
      ok: false,
      cmd: cmdForWhy,
      attachWhyline: args?.whyline !== false,
      signal,
    });
    if (strike.whyline || strike.banner) {
      const prevText = typeof res?.text === "string" ? res.text : (typeof res?.summary === "string" ? res.summary : "");
      res = {
        ...(res && typeof res === "object" ? res : { ok: false }),
        strikeCount: strike.strikeCount,
        ...(strike.whyline ? { whyline: strike.whyline } : {}),
        ...(strike.banner ? { text: [prevText, strike.banner].filter(Boolean).join("\n"), whylineBanner: strike.banner } : {}),
      };
    } else if (res && typeof res === "object") {
      res = { ...res, strikeCount: strike.strikeCount };
    }
  } finally {
    if (tmpPath) { try { unlinkSync(tmpPath); } catch {} }
  }
  return res;
}

function extractPlanSourceForFile(plan: any, targetRelPath: string, baseSource: string): { source?: string; expr?: string } {
  if (!plan || typeof plan !== "object") return {};
  if (typeof plan.expr === "string" && plan.expr.trim()) return { expr: plan.expr.trim() };
  if (typeof plan.content === "string") return { source: plan.content };
  if (typeof plan.source === "string") return { source: plan.source };
  if (typeof plan.afterSource === "string") return { source: plan.afterSource };
  const normTarget = targetRelPath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (Array.isArray(plan.ops)) {
    for (const op of plan.ops) {
      if (op?.kind === "write" && typeof op.content === "string") {
        const p = String(op.path ?? "").replace(/\\/g, "/").replace(/^\.\//, "");
        if (!p || p === normTarget || normTarget.endsWith(`/${p}`) || p.endsWith(`/${normTarget}`)) {
          return { source: op.content };
        }
      }
      if (op?.kind === "edit" && op.arg) {
        const arg = op.arg;
        if (typeof arg === "object" && Array.isArray(arg.edits)) {
          const lines = baseSource.split("\n");
          let changed = false;
          for (const ed of arg.edits) {
            if (Array.isArray(ed.replace)) {
              for (const [s, e, rep] of ed.replace) {
                const start = Math.max(1, Number(s) || 1);
                const end = Math.max(start, Number(e) || start);
                lines.splice(start - 1, end - start + 1, ...String(rep ?? "").split("\n"));
                changed = true;
              }
            }
          }
          if (changed) return { source: lines.join("\n") };
        }
      }
    }
  }
  if (typeof plan.find === "string" && typeof plan.replace === "string" && baseSource.includes(plan.find)) {
    return { source: baseSource.replace(plan.find, plan.replace) };
  }
  return {};
}

async function executeWorldForkPreview(
  args: any,
  ctx: any,
  signal: AbortSignal | undefined,
  sharedStore: CodemodeSharedStore,
  fallbackCwd?: string,
  restricted?: boolean,
): Promise<any> {
  const isRestricted = restricted ?? isRestrictedReadOnlyContext(ctx);
  const safeCwd = resolveContainedSubCwd(args?.cwd, ctx?.cwd ?? fallbackCwd, { restricted: isRestricted, ctx });
  const plans = args?.plans && typeof args.plans === "object" ? args.plans : {};
  const preview = typeof args?.preview === "string"
    ? { url: args.preview }
    : (args?.preview && typeof args.preview === "object" ? args.preview : {});
  const entries = Object.entries(plans);
  const allHtml = entries.length > 0 && entries.every(([, spec]: [string, any]) => spec && typeof spec === "object" && typeof spec.html === "string");
  if (allHtml) {
    const options = entries.map(([label, spec]: [string, any], idx) => ({
      id: String(spec.id || String.fromCharCode(65 + idx)),
      label,
      html: String(spec.html),
      ...(typeof spec.summary === "string" ? { summary: spec.summary } : {}),
      ...(typeof spec.recommended === "boolean" ? { recommended: spec.recommended } : {}),
    }));
    return await runEgoCompare(
      {
        title: typeof preview.title === "string" ? preview.title : "tx.fork Visual Comparison",
        baselinePreserved: typeof preview.baselinePreserved === "string" ? preview.baselinePreserved : undefined,
        options,
        tokensPath: typeof preview.tokensPath === "string" ? preview.tokensPath : undefined,
        boardWidth: typeof preview.boardWidth === "number" ? preview.boardWidth : undefined,
        cwd: safeCwd,
        restricted: isRestricted,
      },
      sharedStore,
      signal,
    );
  }
  const baseUrl = typeof preview.url === "string" && preview.url.trim() ? preview.url.trim() : undefined;
  const states: Array<Record<string, unknown>> = [];
  if (baseUrl) {
    states.push({
      label: typeof preview.baselineLabel === "string" ? preview.baselineLabel : "Baseline",
      url: baseUrl,
      ...(preview.selector ? { selector: preview.selector } : {}),
    });
  }
  for (const [name, spec] of entries) {
    const s = spec && typeof spec === "object" ? (spec as Record<string, unknown>) : {};
    states.push({
      label: name,
      url: typeof s.url === "string" && s.url ? s.url : baseUrl,
      ...(typeof s.mutateJs === "string" ? { mutateJs: s.mutateJs } : {}),
      ...(s.act !== undefined ? { act: s.act } : {}),
      ...(s.action !== undefined ? { action: s.action } : {}),
      ...(typeof s.selector === "string" ? { selector: s.selector } : (preview.selector ? { selector: preview.selector } : {})),
      ...(typeof s.waitMs === "number" ? { waitMs: s.waitMs } : {}),
    });
  }
  return await runEgoCompare(
    {
      urls: states as any,
      selector: typeof preview.selector === "string" ? preview.selector : undefined,
      viewportWidth: typeof preview.viewportWidth === "number" ? preview.viewportWidth : undefined,
      viewportHeight: typeof preview.viewportHeight === "number" ? preview.viewportHeight : undefined,
      dark: typeof preview.dark === "boolean" ? preview.dark : undefined,
      cwd: safeCwd,
    },
    sharedStore,
    signal,
  );
}

async function executeWorldDiscriminate(
  args: any,
  ctx: any,
  signal: AbortSignal | undefined,
  fallbackCwd?: string,
  restricted?: boolean,
): Promise<any> {
  const isRestricted = restricted ?? isRestrictedReadOnlyContext(ctx);
  const safeCwd = resolveContainedSubCwd(args?.cwd, ctx?.cwd ?? fallbackCwd, { restricted: isRestricted, ctx });
  const plans = args?.plans && typeof args.plans === "object" ? args.plans : {};
  const entries = Object.entries(plans);
  if (entries.length < 2) {
    return { ok: false, error: "tx.fork(..., { discriminate }) requires at least 2 plans to compare" };
  }
  const [[nameA, planA], [nameB, planB]] = entries as [[string, any], [string, any]];
  const disc = typeof args?.discriminate === "string"
    ? { target: args.discriminate }
    : (args?.discriminate && typeof args.discriminate === "object" ? args.discriminate : {});
  const target = String(disc.target ?? "").trim();
  const at = typeof disc.at === "string" ? disc.at.trim() : undefined;
  const scenarios = Array.isArray(disc.scenarios) ? disc.scenarios : (Array.isArray(args?.scenarios) ? args.scenarios : undefined);
  const targetPath = target.includes("::") ? target.slice(0, target.indexOf("::")).trim() : (at ? at.replace(/:\d+$/, "") : "");
  const absFile = targetPath ? resolve(safeCwd, targetPath) : "";
  const baseSource = absFile && existsSync(absFile) ? readFileSync(absFile, "utf8") : "";
  const extA = extractPlanSourceForFile(planA, targetPath, baseSource);
  const extB = extractPlanSourceForFile(planB, targetPath, baseSource);
  if (extA.expr && extB.expr) {
    const whyRes = await runProbeWhy(
      {
        compare: [extA.expr, extB.expr],
        ...(at ? { at } : {}),
        ...(target ? { target } : {}),
        ...(scenarios ? { scenarios } : {}),
        cwd: safeCwd,
      },
      { cwd: safeCwd, signal },
    );
    return {
      ok: whyRes.ok,
      planA: nameA,
      planB: nameB,
      target: whyRes.target ?? target,
      equivalent: whyRes.equivalent ?? false,
      witness: whyRes.witness,
      summary: whyRes.summary,
      ...(whyRes.error ? { error: whyRes.error } : {}),
    };
  }
  if (!target || !target.includes("::")) {
    return { ok: false, error: "tx.fork(..., { discriminate }) requires target in 'path::symbol' format (or { at, target } with plan exprs)" };
  }
  const sourceA = extA.source ?? baseSource;
  const sourceB = extB.source ?? baseSource;
  const diffRes = await runDiffSemantics(target, {
    beforeSource: sourceA,
    afterSource: sourceB,
    cwd: safeCwd,
    ...(scenarios ? { inputs: scenarios } : {}),
  });
  const firstCls = diffRes.classes[0];
  const summary = diffRes.equivalent
    ? `[DISCRIMINATE] ${nameA} and ${nameB} are semantically equivalent across ${diffRes.testedCount} inputs on ${target}`
    : `[WITNESS x*] ${firstCls?.minInputDisplay ?? "()"} => ${nameA}: ${firstCls?.before.display ?? "?"} | ${nameB}: ${firstCls?.after.display ?? "?"}`;
  return {
    ok: diffRes.ok,
    planA: nameA,
    planB: nameB,
    target,
    equivalent: diffRes.equivalent,
    testedCount: diffRes.testedCount,
    ...(firstCls ? { witness: { args: firstCls.minInput, display: firstCls.minInputDisplay, a: firstCls.before, b: firstCls.after, summary } } : {}),
    summary,
    diff: diffRes,
    ...(diffRes.error ? { error: diffRes.error } : {}),
  };
}

function createVerifyTestWrapper(delegate?: CodemodeBridgeHandler): CodemodeBridgeHandler {
  const wrapped: CodemodeBridgeHandler = async (args, ctx, signal) => {
    const rawObj: Record<string, unknown> = typeof args === "string"
      ? { command: args }
      : (args && typeof args === "object" && !Array.isArray(args) ? { ...(args as Record<string, unknown>) } : {});
    const safeCwd = resolveContainedSubCwd(rawObj.cwd, ctx?.cwd, { ctx });
    const explicitCmd = String(rawObj.command ?? rawObj.testCmd ?? rawObj.cmd ?? "").trim();
    const hasSchedule = Boolean(rawObj.schedule);
    const timeoutMs = typeof rawObj.timeoutMs === "number" ? rawObj.timeoutMs : 15_000;

    let baseRes: any;
    if (typeof delegate === "function" && (!hasSchedule || rawObj.mutants || rawObj.failBeforeFix || !explicitCmd)) {
      baseRes = await delegate(
        { ...rawObj, ...(explicitCmd ? { testCmd: explicitCmd } : {}), cwd: safeCwd },
        ctx,
        signal,
      );
    } else if (!delegate && explicitCmd && !hasSchedule) {
      const runRes = await runStandaloneShellCmd(explicitCmd, safeCwd, timeoutMs, signal);
      baseRes = {
        ok: runRes.ok,
        command: explicitCmd,
        exitCode: runRes.exitCode,
        timedOut: runRes.timedOut,
        output: runRes.output,
        text: runRes.ok ? `[verify.test PASS] ${explicitCmd}` : `[verify.test FAIL] ${explicitCmd} (exit ${runRes.exitCode})`,
      };
    }

    const effectiveCmd = explicitCmd || String(baseRes?.affected?.command ?? "").trim();
    let result: any = baseRes ?? { ok: true };

    if (hasSchedule) {
      const fnStr = typeof rawObj.fn === "string" && rawObj.fn.trim() ? rawObj.fn : undefined;
      const actorStr = typeof rawObj.actor === "string" && rawObj.actor.trim() ? rawObj.actor : undefined;
      const setupStr = typeof rawObj.setup === "string" && rawObj.setup.trim() ? rawObj.setup : undefined;
      const invariantStr = typeof rawObj.invariant === "string" && rawObj.invariant.trim() ? rawObj.invariant : undefined;
      if (!effectiveCmd && !fnStr && !actorStr) {
        return {
          ok: false,
          error: "verify.test({ schedule }) requires a test command (command/testCmd), inline `actor`, or auto-detected affected test command",
        };
      }
      const schedOpts = parseScheduleArg(rawObj.schedule, rawObj);
      const schedRes = await runChronosSchedule({
        ...(effectiveCmd ? { cmd: effectiveCmd } : {}),
        ...(fnStr ? { fn: fnStr } : {}),
        ...(actorStr ? { actor: actorStr } : {}),
        ...(setupStr ? { setup: setupStr } : {}),
        ...(invariantStr ? { invariant: invariantStr } : {}),
        cwd: safeCwd,
        ...schedOpts,
      });
      const combinedOk = (baseRes ? Boolean(baseRes.ok) : true) && schedRes.ok;
      result = {
        ...(baseRes && typeof baseRes === "object" ? baseRes : {}),
        ok: combinedOk,
        ...(schedRes.status === "setup_error" || !baseRes?.status ? { status: schedRes.status } : {}),
        ...(effectiveCmd ? { command: effectiveCmd } : {}),
        schedule: schedRes,
        text: [baseRes?.text, schedRes.text].filter(Boolean).join("\n"),
      };
    } else if (typeof delegate === "function" && explicitCmd && baseRes && !rawObj.mutants && !rawObj.failBeforeFix && baseRes.exitCode === undefined) {
      // When codeweave-pi only returned affected-test discovery for an explicit command, keep baseRes intact unless explicitly failing.
      result = baseRes;
    }

    const failedOnlyDueToMutants = Boolean(
      (
        result?.status === "survivors_found"
        || (
          result?.mutants
          && (
            result.mutants.status === "survivors_found"
            || Number(result.mutants.survivingCount ?? result.mutants.survived ?? 0) > 0
            || (Array.isArray(result.mutants.survivingMutants) && result.mutants.survivingMutants.length > 0)
            || (Array.isArray(result.mutants.survivors) && result.mutants.survivors.length > 0)
          )
        )
      )
      && baseRes?.affected?.ok !== false
      && baseRes?.testOk !== false
      && (baseRes?.exitCode === undefined || baseRes?.exitCode === 0),
    );
    const passedWithZeroExit = result?.exitCode === 0 && result?.ok !== false;
    const failedDueToSchedule = Boolean(hasSchedule && result?.schedule && result.schedule.ok === false);
    const suppressWhyline = failedOnlyDueToMutants || failedDueToSchedule || passedWithZeroExit;

    if (effectiveCmd && !suppressWhyline) {
      const sKey = strikeSessionKey(ctx);
      const fp = `verify.test:${effectiveCmd}`;
      const strike = await trackFaultStrikeAndMaybeWhyline({
        sessionKey: sKey,
        cwd: safeCwd,
        fingerprint: fp,
        ok: Boolean(result?.ok !== false),
        cmd: effectiveCmd,
        attachWhyline: rawObj.whyline !== false,
        signal,
      });
      if (strike.whyline || strike.banner) {
        const prevText = typeof result?.text === "string" ? result.text : (typeof result?.summary === "string" ? result.summary : "");
        result = {
          ...(result && typeof result === "object" ? result : { ok: false }),
          strikeCount: strike.strikeCount,
          ...(strike.whyline ? { whyline: strike.whyline } : {}),
          ...(strike.banner ? { text: [prevText, strike.banner].filter(Boolean).join("\n"), whylineBanner: strike.banner } : {}),
        };
      } else if (strike.strikeCount > 0 && result && typeof result === "object") {
        result = { ...result, strikeCount: strike.strikeCount };
      }
    }
    return result;
  };
  (wrapped as any)[VERIFY_TEST_WRAPPED_SYM] = true;
  return wrapped;
}

/** Resolve a bridge op handler, transparently augmenting `verify.test` with Chronos scheduling & Strike-2 [WHYLINE]. */
export function resolveBridgeHandler(
  bridge: Map<string, CodemodeBridgeHandler>,
  op: string,
): CodemodeBridgeHandler | undefined {
  const direct = bridge.get(op);
  if (op === "verify.test") {
    if (direct && (direct as any)[VERIFY_TEST_WRAPPED_SYM]) return direct;
    return createVerifyTestWrapper(direct);
  }
  if (op === "world.trim" && typeof direct === "function") {
    return async (args, ctx, signal) => {
      const res = await direct(args, ctx, signal);
      if (res && typeof res === "object" && res.applied !== true && args?.apply !== true && res.ok !== false) {
        const prevText = typeof res.text === "string" ? res.text : "";
        const hint = "apply: false (dry-run) — pass { apply: true } to apply";
        if (!prevText.includes("apply: true")) {
          return { ...res, text: prevText ? `${prevText}\n[tx.trim] ${hint}` : `[tx.trim] ${hint}` };
        }
      }
      return res;
    };
  }
  return direct;
}
import {
  CODEMODE_MAX_OUTPUT_BYTES,
  CODEMODE_MAX_OUTPUT_TOKENS,
  CODEMODE_QUICKJS_INTERNAL_MAX_TOKENS,
  EvidenceStore,
  __jeito_project_return,
  formatEvidenceManifest,
  formatEvidenceSize,
  getCodemodeMaxOutputBytes,
  getCodemodeMaxOutputTokens,
  getEvidenceStore,
  FrameStore,
  getFrameStore,
  formatSectionOmissionMarker,
  packValue,
  parseCodemodeTextSections,
  projectCodemodeReturn,
  truncateSectionedTextToBytes,
  type CodemodeTextSection,
} from "./codemode-evidence.ts";
import { CodemodeLibStore, LIB_VALIDATION_PARAMS, type StoredLens, validateLensName, validateLensSource } from "./codemode-lib.ts";
import {
  analyzeNodeTopLevelSyntax,
  collectHelperFreeIdentifiers,
  isDirectNamedFunctionDeclaration,
  precompileCodemodeCell,
  type ExportedHelperDef,
} from "./codemode-precompile.ts";
import { buildCodemodeHeader, buildCodemodeTextbook } from "./codemode-textbook.ts";
import {
  CapabilityLedger,
  checkBridgeOpCapability,
  recordLastStructuredPayload,
  restoreStructuredToolPayload,
  runBridgedInterpreterProcess,
  selfJobDeadlockError,
  startCodemodeSocketBridge,
  stripAnsiSgr,
  writeNodeBridgeClient,
  writePythonBridgeDir,
  resolvePythonRuntimeBin,
} from "./codemode-node-bridge.ts";
import {
  CODEMODE_CELLS_MAX_BYTES,
  CODEMODE_CELLS_MAX_COUNT,
  CODEMODE_RETURN_STORE_MAX_BYTES,
  CodemodeCellStore,
  CodemodeReplayJournal,
  CodemodeSharedStore,
  type CarriedNotebookBinding,
  type CodemodeCellRecord,
  canonicalProjectRoot,
  formatCellList,
  formatCellShow,
  formatCellSummaryLine,
  getCodemodeCellStore,
  getCodemodeReplayJournal,
  getSharedCodemodeStore,
  hashToolArgs,
  tryParseJsonReturnValue,
} from "./codemode-store.ts";
export {
  CODEMODE_CELLS_MAX_BYTES,
  CODEMODE_CELLS_MAX_COUNT,
  CODEMODE_MAX_OUTPUT_BYTES,
  CODEMODE_MAX_OUTPUT_TOKENS,
  CODEMODE_QUICKJS_INTERNAL_MAX_TOKENS,
  CODEMODE_RETURN_STORE_MAX_BYTES,
  CapabilityLedger,
  CodemodeCellStore,
  CodemodeReplayJournal,
  CodemodeSharedStore,
  EvidenceStore,
  __jeito_project_return,
  computeCellHash,
  getCodemodeCellStore,
  getCodemodeMaxOutputBytes,
  getCodemodeMaxOutputTokens,
  getCodemodeReplayJournal,
  getEvidenceStore,
  FrameStore,
  getFrameStore,
  getSharedCodemodeStore,
  packValue,
  precompileCodemodeCell,
  projectCodemodeReturn,
  transpileCodemodeRawLiterals,
};
export const CODEMODE_BRIDGE_KEY = Symbol.for("pi.agent.jeito.codemodeBridge.v1");
export const CODEMODE_LIB_STORE_KEY = Symbol.for("pi.agent.jeito.codemodeLibStore.v1");
export const EFFECTIVE_DESCRIPTION_KEY = Symbol.for("pi.agent.tooltap.effectiveDescription.v1");
export const USED_PATCH_DIRECTIVE_SYM = Symbol.for("pi.agent.codemode.usedPatchDirective.v1");
export const GIT_QUERY_TIMEOUT_MS = 20_000;
export type CodemodeBridgeHandler = (args: any, ctx: any, signal?: AbortSignal) => Promise<any>;

export function getCodemodeBridge(): Map<string, CodemodeBridgeHandler> {
  return ((globalThis as any)[CODEMODE_BRIDGE_KEY] ??= new Map());
}

export function getSharedLibStore(appendEntry?: (customType: string, data?: unknown) => void): CodemodeLibStore {
  let existing = (globalThis as any)[CODEMODE_LIB_STORE_KEY] as CodemodeLibStore | undefined;
  if (!existing) {
    existing = new CodemodeLibStore(appendEntry);
    (globalThis as any)[CODEMODE_LIB_STORE_KEY] = existing;
  }
  return existing;
}

function registerDeltaBridgeOps(bridge: Map<string, CodemodeBridgeHandler>, fallbackCwd?: string, getActiveTools?: () => unknown): void {
  const safeDeltaCwd = (args: any, ctx: any): string =>
    resolveContainedSubCwd(args?.cwd, ctx?.cwd ?? fallbackCwd, { ctx, activeTools: getActiveTools?.() });
  const safeTimeout = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) ? v : undefined;
  const obj = (args: any): Record<string, any> =>
    args && typeof args === "object" ? args : {};

  bridge.set("delta.status", async (args, ctx, signal) => {
    try { return await (await loadDeltaMod()).getDeltaStatus({ cwd: safeDeltaCwd(args, ctx), verifyBin: args?.verifyBin === true, signal }); }
    catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
  });
  bridge.set("delta.blame", async (args, ctx, signal) => {
    try {
      const { path, lines, revision, timeoutMs } = obj(args);
      return await (await loadDeltaMod()).runDeltaBlame(
        String(path ?? ""),
        { lines, revision, timeoutMs: safeTimeout(timeoutMs), cwd: safeDeltaCwd(args, ctx) },
        signal,
      );
    } catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
  });
  bridge.set("delta.notes", async (args, ctx, signal) => {
    try {
      const { path, lines, kinds, revision, show, timeoutMs } = obj(args);
      return await (await loadDeltaMod()).runDeltaNotes(
        String(path ?? ""),
        { lines, kinds, revision, show, timeoutMs: safeTimeout(timeoutMs), cwd: safeDeltaCwd(args, ctx) },
        signal,
      );
    } catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
  });
  bridge.set("delta.noteAdd", async (args, ctx, signal) => {
    try {
      const { path, lines, kind, text, revision, timeoutMs } = obj(args);
      return await (await loadDeltaMod()).runDeltaNoteAdd(
        String(path ?? ""),
        { lines, kind, text, revision, timeoutMs: safeTimeout(timeoutMs), cwd: safeDeltaCwd(args, ctx) },
        signal,
      );
    } catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
  });
  bridge.set("delta.why", async (args, ctx, signal) => {
    try {
      const { path, lines, question, model, kinds, revision, timeoutMs } = obj(args);
      return await (await loadDeltaMod()).runDeltaWhy(
        String(path ?? ""),
        { lines, question, model, kinds, revision, timeoutMs: safeTimeout(timeoutMs), cwd: safeDeltaCwd(args, ctx) },
        signal,
      );
    } catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
  });
  bridge.set("delta.search", async (args, ctx, signal) => {
    try {
      const { query, local, limit, subagents, similarTo, timeoutMs } = obj(args);
      return await (await loadDeltaMod()).runDeltaSearch(
        String(query ?? ""),
        { local, limit, subagents, similarTo, timeoutMs: safeTimeout(timeoutMs), cwd: safeDeltaCwd(args, ctx) },
        signal,
      );
    } catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
  });
  bridge.set("delta.show", async (args, ctx, signal) => {
    try {
      const { thread, format, messages, current, timeoutMs } = obj(args);
      return await (await loadDeltaMod()).runDeltaShow(
        thread,
        { format, messages, current, timeoutMs: safeTimeout(timeoutMs), cwd: safeDeltaCwd(args, ctx) },
        signal,
      );
    } catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
  });
  bridge.set("delta.tree", async (args, ctx, signal) => {
    try {
      const { thread, cursor, timeoutMs } = obj(args);
      return await (await loadDeltaMod()).runDeltaTree(
        thread,
        { cursor, timeoutMs: safeTimeout(timeoutMs), cwd: safeDeltaCwd(args, ctx) },
        signal,
      );
    } catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
  });
  bridge.set("delta.send", async (args, ctx, signal) => {
    try {
      const { thread, message, from, timeoutMs } = obj(args);
      return await (await loadDeltaMod()).runDeltaSend(
        String(thread ?? ""),
        String(message ?? ""),
        { from, timeoutMs: safeTimeout(timeoutMs), cwd: safeDeltaCwd(args, ctx) },
        signal,
      );
    } catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
  });
  bridge.set("delta.fork", async (args, ctx, signal) => {
    try {
      const {
        thread, name, subthread, sharedWorktrees, atVersion, fromVersion, atAnchor, revertToAnchor, revertNotice, timeoutMs,
      } = obj(args);
      return await (await loadDeltaMod()).runDeltaFork(
        {
          thread, name, subthread, sharedWorktrees, atVersion, fromVersion, atAnchor, revertToAnchor, revertNotice,
          timeoutMs: safeTimeout(timeoutMs), cwd: safeDeltaCwd(args, ctx),
        },
        signal,
      );
    } catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
  });
  bridge.set("delta.merge", async (args, ctx, signal) => {
    try {
      const { child, into, timeoutMs } = obj(args);
      return await (await loadDeltaMod()).runDeltaMerge(
        String(child ?? ""),
        { into, timeoutMs: safeTimeout(timeoutMs), cwd: safeDeltaCwd(args, ctx) },
        signal,
      );
    } catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
  });
  bridge.set("delta.aliasCommit", async (args, ctx, signal) => {
    try {
      const { newRev, oldRev, onto, timeoutMs } = obj(args);
      return await (await loadDeltaMod()).runDeltaAliasCommit(
        String(newRev ?? ""),
        String(oldRev ?? ""),
        { onto, timeoutMs: safeTimeout(timeoutMs), cwd: safeDeltaCwd(args, ctx) },
        signal,
      );
    } catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
  });
}

/** Register Shell-owned spill.* and lib.* bridge ops onto the shared __jeito_rt bridge map. */
export interface JsonLeafChange {
  path: string;
  before?: unknown;
  after?: unknown;
}

const MAX_UPDATE_JSON_LEAF_CHANGES = 20;

function isPlainJsonObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val && typeof val === "object" && !Array.isArray(val));
}

function jsonDeepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!jsonDeepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (isPlainJsonObject(a) && isPlainJsonObject(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    for (const k of aKeys) {
      if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
      if (!jsonDeepEqual(a[k], b[k])) return false;
    }
    return true;
  }
  return false;
}

function formatJsonChildPath(base: string, key: string): string {
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) {
    return base ? `${base}.${key}` : key;
  }
  return `${base}[${JSON.stringify(key)}]`;
}

function redactValueForKey(val: unknown, key?: string): unknown {
  if (key && typeof val === "string" && val.length > 0 && isSensitiveKeyName(key)) {
    return "[REDACTED]";
  }
  return redactSecretsValue(val);
}

function detectJsonFormatting(rawText: string): { eol: string; hasTrailingNl: boolean; indent: number | string | undefined } {
  const eol = rawText.includes("\r\n") ? "\r\n" : "\n";
  const hasTrailingNl = rawText.endsWith("\n");
  let indent: number | string | undefined = undefined;
  if (rawText.includes("\n")) {
    indent = 2;
    for (const line of rawText.split(/\r?\n/).slice(1, 40)) {
      const m = /^([ \t]+)\S/.exec(line);
      if (m?.[1]) {
        indent = m[1].startsWith("\t") ? "\t" : Math.min(8, m[1].length);
        break;
      }
    }
  }
  return { eol, hasTrailingNl, indent };
}

function findUniqueIdentityKey(arr: unknown[]): string | undefined {
  const CANDIDATES = ["id", "key", "slug", "company", "name", "email", "url"];
  for (const k of CANDIDATES) {
    const seen = new Set<string>();
    let valid = arr.length > 0;
    for (const item of arr) {
      if (!isPlainJsonObject(item)) { valid = false; break; }
      const v = item[k];
      if ((typeof v !== "string" && typeof v !== "number") || String(v).trim() === "") { valid = false; break; }
      const sv = String(v);
      if (seen.has(sv)) { valid = false; break; }
      seen.add(sv);
    }
    if (valid) return k;
  }
  return undefined;
}

export function mergeSecretPreservingJson(
  rawBefore: unknown,
  redactedBefore: unknown,
  mutatedAfter: unknown,
  opts: { allowRedactedWrite?: boolean } = {},
): { merged: unknown; changes: JsonLeafChange[]; totalLeafChanges: number; updatedKeys: string[] } {
  const allowRedactedWrite = opts.allowRedactedWrite === true;
  const allChanges: JsonLeafChange[] = [];

  const pushChange = (path: string, hasBefore: boolean, beforeVal: unknown, hasAfter: boolean, afterVal: unknown) => {
    const entry: JsonLeafChange = { path: path || "$root" };
    if (hasBefore) entry.before = beforeVal;
    if (hasAfter) entry.after = afterVal;
    allChanges.push(entry);
  };

  const walk = (rawVal: unknown, redVal: unknown, nextVal: unknown, currentPath: string, propKey?: string): unknown => {
    // 1. Untouched subtree (including untouched "[REDACTED]" or "?pwd=[REDACTED]" values): preserve raw disk bytes 100%!
    if (jsonDeepEqual(redVal, nextVal)) {
      return rawVal;
    }

    // 2. Both plain objects -> recurse key-by-key
    if (isPlainJsonObject(rawVal) && isPlainJsonObject(redVal) && isPlainJsonObject(nextVal)) {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(nextVal)) {
        const childPath = formatJsonChildPath(currentPath, k);
        if (Object.prototype.hasOwnProperty.call(rawVal, k)) {
          out[k] = walk(rawVal[k], redVal[k], nextVal[k], childPath, k);
        } else {
          out[k] = nextVal[k];
          pushChange(childPath, false, undefined, true, redactValueForKey(nextVal[k], k));
        }
      }
      for (const k of Object.keys(rawVal)) {
        if (!Object.prototype.hasOwnProperty.call(nextVal, k)) {
          const childPath = formatJsonChildPath(currentPath, k);
          pushChange(childPath, true, redVal[k], false, undefined);
        }
      }
      return out;
    }

    // 3. Both arrays -> preserve untouched/shifted elements and merge mutated items recursively
    if (Array.isArray(rawVal) && Array.isArray(redVal) && Array.isArray(nextVal)) {
      const out: unknown[] = new Array(nextVal.length);
      const usedRawIndices = new Set<number>();
      const sameLength = rawVal.length === nextVal.length;
      const idKey = !sameLength ? findUniqueIdentityKey(redVal) : undefined;
      const rawById = new Map<string, number>();
      if (idKey) {
        for (let j = 0; j < redVal.length; j++) {
          const el = redVal[j];
          if (isPlainJsonObject(el)) rawById.set(String(el[idKey]), j);
        }
      }

      for (let i = 0; i < nextVal.length; i++) {
        const nextEl = nextVal[i];
        const elPath = `${currentPath}[${i}]`;
        if (i < rawVal.length && !usedRawIndices.has(i) && jsonDeepEqual(redVal[i], nextEl)) {
          out[i] = rawVal[i];
          usedRawIndices.add(i);
          continue;
        }
        if (!sameLength) {
          let exactMatchIdx = -1;
          for (let j = 0; j < redVal.length; j++) {
            if (!usedRawIndices.has(j) && jsonDeepEqual(redVal[j], nextEl)) {
              exactMatchIdx = j;
              break;
            }
          }
          if (exactMatchIdx >= 0) {
            out[i] = rawVal[exactMatchIdx];
            usedRawIndices.add(exactMatchIdx);
            continue;
          }
          if (idKey && isPlainJsonObject(nextEl) && (typeof nextEl[idKey] === "string" || typeof nextEl[idKey] === "number")) {
            const matchIdx = rawById.get(String(nextEl[idKey]));
            if (matchIdx !== undefined && !usedRawIndices.has(matchIdx)) {
              usedRawIndices.add(matchIdx);
              out[i] = walk(rawVal[matchIdx], redVal[matchIdx], nextEl, elPath);
              continue;
            }
          }
        }
        if (i < rawVal.length && !usedRawIndices.has(i)) {
          usedRawIndices.add(i);
          out[i] = walk(rawVal[i], redVal[i], nextEl, elPath);
        } else {
          out[i] = nextEl;
          pushChange(elPath, false, undefined, true, redactSecretsValue(nextEl));
        }
      }
      for (let j = 0; j < rawVal.length; j++) {
        if (!usedRawIndices.has(j)) {
          pushChange(`${currentPath}[${j}]`, true, redVal[j], false, undefined);
        }
      }
      return out;
    }

    // 4. Modified leaf: refuse atomically if newly modified string introduces literal `[REDACTED]` over a previously unredacted secret!
    if (
      !allowRedactedWrite
      && typeof nextVal === "string"
      && nextVal.includes("[REDACTED]")
      && typeof rawVal === "string"
      && typeof redVal === "string"
      && rawVal !== redVal
      && nextVal !== redVal
    ) {
      const label = currentPath || "$root";
      throw new Error(
        `Refused fs.updateJson: modified field '${label}' introduces literal '[REDACTED]' over a previously unredacted secret (pass { allowRedactedWrite: true } if intentional)`,
      );
    }

    pushChange(currentPath || "$root", true, redVal, true, redactValueForKey(nextVal, propKey));
    return nextVal;
  };

  const merged = walk(rawBefore, redactedBefore, mutatedAfter, "");
  const updatedKeys: string[] = [];
  if (isPlainJsonObject(rawBefore) && isPlainJsonObject(merged)) {
    for (const k of new Set([...Object.keys(rawBefore), ...Object.keys(merged)])) {
      const hadBefore = Object.prototype.hasOwnProperty.call(rawBefore, k);
      const hasAfter = Object.prototype.hasOwnProperty.call(merged, k);
      if (!hadBefore || !hasAfter || !jsonDeepEqual(rawBefore[k], merged[k])) {
        updatedKeys.push(k);
      }
    }
  } else if (!jsonDeepEqual(rawBefore, merged)) {
    updatedKeys.push("$root");
  }

  return {
    merged,
    changes: allChanges.slice(0, MAX_UPDATE_JSON_LEAF_CHANGES),
    totalLeafChanges: allChanges.length,
    updatedKeys,
  };
}

export function registerShellBridgeOps(options: {
  appendEntry?: (customType: string, data?: unknown) => void;
  fallbackSessionKey?: string;
  session?: any;
  getRegisteredTools?: () => unknown;
  getActiveTools?: () => unknown;
} = {}): { libStore: CodemodeLibStore } {
  const bridge = getCodemodeBridge();
  const libStore = options.appendEntry ? new CodemodeLibStore(options.appendEntry) : getSharedLibStore();
  (globalThis as any)[CODEMODE_LIB_STORE_KEY] = libStore;
  const storeFor = (ctx: any) => getEvidenceStore(ctx, options.fallbackSessionKey, undefined, { registeredTools: options.getRegisteredTools?.() });
  const kvFor = (ctx: any) => getSharedCodemodeStore(options.session, ctx, options.fallbackSessionKey);
  const isRestricted = (ctx: any): boolean => isRestrictedReadOnlyContext(ctx, options.getActiveTools?.());
  bridge.set("store.get", async (args, ctx) => ({ ok: true, value: kvFor(ctx).get(String(args?.key ?? "")) }));
  bridge.set("store.set", async (args, ctx) => { kvFor(ctx).set(String(args?.key ?? ""), args?.value); return { ok: true }; });
  bridge.set("store.setMany", async (args, ctx) => { kvFor(ctx).setMany(args?.entries ?? {}); return { ok: true }; });
  bridge.set("store.keys", async (_args, ctx) => ({ ok: true, keys: kvFor(ctx).keys() }));
  bridge.set("store.setReturn", async (args, ctx) => { kvFor(ctx).persistReturnValue(typeof args?.cellId === "string" ? args.cellId : undefined, args?.value); return { ok: true }; });
  bridge.set("spill.put", async (args, ctx) => {
    const store = storeFor(ctx);
    return store.put(args?.value, { label: args?.label });
  });
  bridge.set("spill.get", async (args, ctx) => {
    const store = storeFor(ctx);
    try {
      const opts = args?.opts && typeof args.opts === "object"
        ? args.opts
        : {
            ...(args?.raw === true ? { raw: true } : {}),
            ...(typeof args?.maxBytes === "number" ? { maxBytes: args.maxBytes } : {}),
          };
      return store.get(String(args?.id ?? ""), args?.path, opts);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  bridge.set("spill.slice", async (args, ctx) => {
    const store = storeFor(ctx);
    try {
      return await store.slice(String(args?.id ?? ""), args?.startLine, args?.endLine, args?.fieldEndLine);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  bridge.set("spill.search", async (args, ctx) => {
    const store = storeFor(ctx);
    try {
      const hasId = typeof args?.id === "string" && args.id.trim().length > 0;
      if (!hasId) {
        const pat = String(args?.pattern ?? args?.query ?? "");
        return await store.searchAll(pat, args?.opts && typeof args.opts === "object" ? args.opts : {});
      }
      return await store.search(String(args.id), String(args?.pattern ?? ""), args?.opts ?? {});
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  bridge.set("spill.rank", async (args, ctx) => {
    const store = storeFor(ctx);
    try {
      return store.extractRankableItems(String(args?.id ?? ""), args?.opts ?? {});
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  bridge.set("spill.bundle", async (args, ctx) => {
    const store = storeFor(ctx);
    try {
      const handles = Array.isArray(args?.handles) ? args.handles.map(String) : [];
      const header = typeof args?.header === "string" ? args.header : "";
      const text = header
        ? await store.bundle(header, handles, args?.opts ?? {})
        : await store.bundle(handles, args?.opts ?? {});
      return { ok: true, text };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  bridge.set("spill.diff", async (args, ctx) => {
    const store = storeFor(ctx);
    try {
      return await store.diff(String(args?.idA ?? args?.a ?? ""), String(args?.idB ?? args?.b ?? ""), args?.opts ?? {});
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  bridge.set("spill.list", async (_args, ctx) => {
    const store = storeFor(ctx);
    return store.list();
  });
  const handleFramesPipe = async (args: any, ctx: any, signal?: AbortSignal) => {
    const store = storeFor(ctx);
    const rawDest = typeof args?.destPath === "string" ? args.destPath.trim() : "";
    if (!rawDest) return { ok: false, error: "frames.pipe requires a non-empty destPath" };
    let destAbs: string;
    let relPath: string;
    try {
      const checked = assertSafeWorkspaceWritePath(rawDest, ctx?.cwd ? String(ctx.cwd) : process.cwd(), { restricted: isRestricted(ctx), ctx });
      destAbs = checked.absPath;
      relPath = checked.relPath;
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    const rawSel = args?.selector ?? args?.parts;
    const parts = Array.isArray(rawSel)
      ? rawSel.map((s: unknown) => String(s ?? "").trim()).filter(Boolean)
      : (typeof rawSel === "string" && rawSel.trim() ? [rawSel.trim()] : []);
    if (parts.length === 0) return { ok: false, error: "frames.pipe requires a non-empty selector or array of selectors" };
    const chunks: string[] = [];
    for (const sel of parts) {
      chunks.push(store.resolveRawText(sel).text);
    }
    const sepStr = typeof args?.separator === "string" ? args.separator : "\n";
    const payloadText = chunks.join(sepStr);
    const mode = args?.mode === "append" ? "append" : "write";
    const overwrite = args?.overwrite !== false;
    if (mode === "write" && !overwrite && existsSync(destAbs)) {
      return { ok: false, error: `Destination already exists (pass overwrite: true): ${relPath}` };
    }
    let finalText = payloadText;
    if (mode === "append" && existsSync(destAbs)) {
      const existing = readFileSync(destAbs, "utf8");
      finalText = existing.length === 0 || existing.endsWith("\n") ? `${existing}${payloadText}` : `${existing}\n${payloadText}`;
    }
    mkdirSync(dirname(destAbs), { recursive: true });
    const tmpPath = `${destAbs}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    try {
      writeFileSync(tmpPath, finalText, { encoding: "utf8" });
      renameSync(tmpPath, destAbs);
    } catch (err) {
      try { rmSync(tmpPath, { force: true }); } catch {}
      throw err;
    }
    let hash = computeCellHash(finalText);
    if (typeof ctx?.executeTool === "function") {
      try {
        const readRes = await ctx.executeTool("read", { path: `${relPath}:1..5` }, { signal, insideCodemode: true });
        const inner = readRes && typeof readRes === "object" && "result" in readRes ? readRes.result : readRes;
        const scHash = inner?.structuredContent?.hash ?? inner?.details?.hash;
        if (typeof scHash === "string" && /^[0-9A-Fa-f]{6,16}$/.test(scHash)) {
          hash = scHash.toUpperCase();
        } else if (Array.isArray(inner?.content)) {
          const txt = inner.content.filter((b: any) => b?.type === "text").map((b: any) => b.text).join("\n");
          const m = /^\[[^\n#\]]+#([0-9A-Fa-f]{6,16})\]/m.exec(txt);
          if (m?.[1]) hash = m[1].toUpperCase();
        }
      } catch {}
    }
    return {
      ok: true,
      path: relPath,
      bytes: Buffer.byteLength(finalText, "utf8"),
      lines: finalText.split(/\r?\n/).length,
      hash,
    };
  };
  bridge.set("frames.pipe", async (args, ctx, signal) => {
    try { return await handleFramesPipe(args, ctx, signal); }
    catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
  });
  bridge.set("spill.pipe", async (args, ctx, signal) => {
    try { return await handleFramesPipe(args, ctx, signal); }
    catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
  });
  bridge.set("frames.get", bridge.get("spill.get")!);
  bridge.set("frames.slice", bridge.get("spill.slice")!);
  bridge.set("frames.search", bridge.get("spill.search")!);
  bridge.set("frames.rank", bridge.get("spill.rank")!);
  bridge.set("frames.bundle", bridge.get("spill.bundle")!);
  bridge.set("frames.diff", bridge.get("spill.diff")!);
  bridge.set("frames.list", bridge.get("spill.list")!);
  bridge.set("frames.pin", async (args, ctx) => {
    const store = storeFor(ctx);
    try {
      const summaryOrId = String(args?.summary ?? args?.id ?? args?.frameId ?? "");
      const opts = args?.opts && typeof args.opts === "object" ? args.opts : {};
      return store.pin(summaryOrId, {
        ...(typeof args?.kind === "string" ? { kind: args.kind } : {}),
        ...(typeof args?.frameId === "string" ? { frameId: args.frameId } : {}),
        ...opts,
      });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  bridge.set("frames.pins", async (args, ctx) => {
    const store = storeFor(ctx);
    try {
      const opts = args?.opts && typeof args.opts === "object" ? args.opts : (args && typeof args === "object" ? args : {});
      return store.pins(opts);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  bridge.set("spill.pin", bridge.get("frames.pin")!);
  bridge.set("spill.pins", bridge.get("frames.pins")!);
  bridge.set("frames.last", async (args, ctx) => {
    const store = storeFor(ctx);
    try {
      const rawTool = typeof args?.tool === "string"
        ? args.tool.trim()
        : (typeof args?.toolName === "string" ? args.toolName.trim() : "");
      const enrichFrameOut = (handle: string) => {
        const meta = store.resolve(handle);
        if (args?.path) return store.get(handle, args.path);
        const base = store.get(handle, args?.path);
        if (meta && meta.storage !== "tombstone" && base && typeof base === "object" && !Array.isArray(base)) {
          const rawText = store.resolveRawText(handle);
          const fullText = typeof rawText?.text === "string" ? rawText.text : undefined;
          const baseRec = base as Record<string, unknown>;
          return {
            ...baseRec,
            ...(fullText !== undefined ? { text: fullText } : {}),
            ...(baseRec.value === undefined && fullText !== undefined ? { value: fullText } : {}),
            ...(meta.blobPath ? { blobPath: meta.blobPath } : {}),
            ...(meta.externalPath ? { externalPath: meta.externalPath } : {}),
          };
        }
        return base;
      };
      if (rawTool) {
        const clean = rawTool.replace(/^last:/, "");
        const handle = store.resolve(`last:${clean}`)
          ? `last:${clean}`
          : (store.resolve(rawTool) ? rawTool : undefined);
        if (handle) return enrichFrameOut(handle);
        const listed = store.list().items;
        for (let i = listed.length - 1; i >= 0; i--) {
          const item = listed[i];
          if (item?.tool === clean) return enrichFrameOut(item.canonicalId ?? item.id);
        }
        return { ok: false, error: `No recorded frame for tool '${rawTool}'` };
      }
      const listed = store.list().items;
      if (listed.length === 0) return { ok: false, error: "No recorded frames in current session" };
      const latest = listed[listed.length - 1]!;
      return enrichFrameOut(latest.canonicalId ?? latest.id);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  if (options.session && typeof options.session.executeJobs === "function") {
    bridge.set("shell.jobs", async (args, _ctx, signal) => {
      const normArgs = normalizeJobsArgs(args ?? {}) as any;
      const res = await options.session.executeJobs(normArgs ?? {}, signal);
      if (res && typeof res === "object" && res.structuredContent !== undefined) {
        const sc = res.structuredContent;
        if (sc && typeof sc === "object" && !Array.isArray(sc)) {
          return {
            ok: sc.ok !== undefined ? Boolean(sc.ok) : !sc.isError,
            ...sc,
            ...(sc.text === undefined && typeof sc.output === "string" ? { text: sc.output } : {}),
          };
        }
        return sc;
      }
      const txt = Array.isArray(res?.content)
        ? res.content.filter((b: any) => b?.type === "text" && typeof b.text === "string").map((b: any) => b.text).join("\n")
        : "";
      return { ok: !res?.isError, status: res?.details?.status ?? "inspected", ...(res?.details && typeof res.details === "object" ? res.details : {}), text: txt };
    });
  }

  bridge.set("lib.save", async (args, ctx) => libStore.save(args, ctx));
  bridge.set("lib.inspect", async (args, ctx) => {
    const res = libStore.inspect(args, ctx);
    if (res.ok && res.lens) {
      validateLensName(res.lens.name);
      res.lens.source = validateLensSource(res.lens.source);
    }
    return res;
  });
  bridge.set("lib.call", async (args, ctx) => {
    const res = libStore.inspect(args, ctx);
    if (res.ok && res.lens) {
      validateLensName(res.lens.name);
      res.lens.source = validateLensSource(res.lens.source);
    }
    return res;
  });
  bridge.set("lib.list", async (_args, ctx) => libStore.list(ctx));
  bridge.set("lib.remove", async (args, ctx) => libStore.remove(args, ctx));
  interface TxFileRecord {
    path: string;
    existed: boolean;
    beforeBytes?: Buffer;
    beforeSha256?: string;
    afterMutationSha256?: string | null;
  }
  interface ActiveTx {
    txId: string;
    cwdRoot: string;
    restricted: boolean;
    files: Map<string, TxFileRecord>;
    release: () => void;
    settled: boolean;
    abortedByTimeout: boolean;
    safetyTimer: ReturnType<typeof setTimeout>;
  }
  const workspaceQueues = new Map<string, Promise<void>>();
  const activeTxs = new Map<string, ActiveTx>();
  const timedOutTxs = new Set<string>();
  const sha256 = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");
  const canonicalCwd = (ctx: any): string => realpathSync(resolve(ctx?.cwd || process.cwd()));
  const resolveWorkspaceFile = (cwdRoot: string, rawPath: string, restricted = false): string => {
    const trimmed = String(rawPath ?? "").trim();
    if (!trimmed) throw new Error("Transaction path must be non-empty");
    if (isSecretWorkspacePath(trimmed) || isDotGitInternalPath(trimmed)) {
      throw new Error(`Refused secret/credential transaction path: ${rawPath}`);
    }
    if (isSensitiveSystemPath(trimmed)) {
      throw new Error(`Transaction path escapes workspace root (sensitive system path): ${rawPath}`);
    }
    const candidate = isAbsolute(trimmed) ? resolve(trimmed) : resolve(cwdRoot, trimmed);
    if (isSecretWorkspacePath(candidate) || isDotGitInternalPath(candidate)) {
      throw new Error(`Refused secret/credential transaction path: ${rawPath}`);
    }
    if (isSensitiveSystemPath(candidate)) {
      throw new Error(`Transaction path escapes workspace root (sensitive system path): ${rawPath}`);
    }
    let ancestor = candidate;
    while (!existsSync(ancestor)) {
      const parent = dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
    if (!existsSync(ancestor)) {
      throw new Error(`Transaction path has no resolvable ancestor inside workspace: ${rawPath}`);
    }
    const realAncestor = realpathSync(ancestor);
    const rel = relative(ancestor, candidate);
    const canonicalTarget = resolve(realAncestor, rel);
    if (isSecretWorkspacePath(canonicalTarget) || isDotGitInternalPath(canonicalTarget)) {
      throw new Error(`Refused secret/credential transaction path: ${rawPath}`);
    }
    if (isSensitiveSystemPath(canonicalTarget)) {
      throw new Error(`Transaction path escapes workspace root (sensitive system path): ${rawPath}`);
    }
    // Transactional workspace overlays must always remain strictly inside cwdRoot (unlike unrestricted fs.*)
    // so pre-image snapshots & rollbacks can never mutate or delete arbitrary paths outside the workspace.
    if (canonicalTarget === cwdRoot || !canonicalTarget.startsWith(cwdRoot + sep)) {
      throw new Error(`Transaction path escapes workspace root: ${rawPath}`);
    }
    // Also guard against symlinks (including broken symlinks) at candidate itself pointing outside cwdRoot.
    try {
      const lst = lstatSync(candidate);
      if (lst.isSymbolicLink()) {
        const linkTarget = readlinkSync(candidate);
        const resolvedLink = isAbsolute(linkTarget) ? resolve(linkTarget) : resolve(dirname(canonicalTarget), linkTarget);
        const realLink = existsSync(candidate) ? realpathSync(candidate) : resolvedLink;
        if (isSecretWorkspacePath(realLink) || isDotGitInternalPath(realLink) || isSensitiveSystemPath(realLink)) {
          throw new Error(`Transaction symlink target refused: ${rawPath}`);
        }
        if (realLink === cwdRoot || !realLink.startsWith(cwdRoot + sep)) {
          throw new Error(`Transaction symlink target escapes workspace root: ${rawPath}`);
        }
      }
    } catch (err: any) {
      if (err?.code !== "ENOENT") throw err;
    }
    return canonicalTarget;
  };

  const finalizeTx = (tx: ActiveTx) => {
    if (tx.settled) return;
    tx.settled = true;
    clearTimeout(tx.safetyTimer);
    activeTxs.delete(tx.txId);
    tx.release();
  };

  const rollbackTxRecord = (tx: ActiveTx): string[] => {
    if (tx.settled) return [];
    const rollbackErrors: string[] = [];
    try {
      for (const [, rec] of [...tx.files.entries()].reverse()) {
        try {
          const verifiedTarget = resolveWorkspaceFile(tx.cwdRoot, rec.path, tx.restricted);
          const diskExists = existsSync(verifiedTarget);
          if (rec.afterMutationSha256 === undefined) {
            // Mutation threw or never recorded post-mutation state: only no-op when disk still matches pre-state; otherwise report conflict.
            if (!rec.existed) {
              if (!diskExists) continue;
              rollbackErrors.push(`${verifiedTarget}: unexpected file exists on disk without recorded post-mutation state during rollback`);
              continue;
            }
            if (!diskExists) {
              rollbackErrors.push(`${verifiedTarget}: file deleted on disk without recorded post-mutation state during rollback`);
              continue;
            }
            const curSha = sha256(readFileSync(verifiedTarget));
            if (curSha === rec.beforeSha256) continue;
            rollbackErrors.push(`${verifiedTarget}: concurrent external modification detected without recorded post-mutation state during rollback`);
            continue;
          }
          // Detect concurrent external modification after this transaction's recorded mutation.
          if (rec.afterMutationSha256 === null) {
            if (diskExists) {
              rollbackErrors.push(`${verifiedTarget}: concurrent external creation detected during rollback`);
              continue;
            }
          } else if (!diskExists) {
            rollbackErrors.push(`${verifiedTarget}: concurrent external deletion detected during rollback`);
            continue;
          } else {
            const curSha = sha256(readFileSync(verifiedTarget));
            if (curSha !== rec.afterMutationSha256 && curSha !== rec.beforeSha256) {
              rollbackErrors.push(`${verifiedTarget}: concurrent external modification detected during rollback`);
              continue;
            }
          }
          if (rec.existed) {
            if (!diskExists || sha256(readFileSync(verifiedTarget)) !== rec.beforeSha256) {
              writeFileSync(verifiedTarget, rec.beforeBytes!);
            }
          } else {
            try {
              unlinkSync(verifiedTarget);
            } catch (unlinkErr: any) {
              if (unlinkErr?.code !== "ENOENT") throw unlinkErr;
            }
          }
        } catch (fileErr) {
          rollbackErrors.push(`${rec.path}: ${fileErr instanceof Error ? fileErr.message : String(fileErr)}`);
        }
      }
    } finally {
      finalizeTx(tx);
    }
    return rollbackErrors;
  };

  const getActiveTxOrThrow = (txId: string): ActiveTx => {
    if (timedOutTxs.has(txId)) {
      throw new Error(`Transaction '${txId}' timed out and was rolled back`);
    }
    const tx = activeTxs.get(txId);
    if (!tx || tx.settled) throw new Error(`Unknown or settled transaction '${txId}'`);
    return tx;
  };

  bridge.set("tx.begin", async (args, ctx, signal) => {
    const cwdRoot = canonicalCwd(ctx);
    const prev = workspaceQueues.get(cwdRoot) ?? Promise.resolve();
    let releaseLock!: () => void;
    const next = new Promise<void>(r => { releaseLock = r; });
    const tail = prev.then(() => next);
    workspaceQueues.set(cwdRoot, tail);
    await prev;
    if (signal?.aborted) {
      releaseLock();
      if (workspaceQueues.get(cwdRoot) === tail) workspaceQueues.delete(cwdRoot);
      throw new Error("Transaction aborted before start");
    }
    const txId = `tx_${randomUUID().slice(0, 12)}`;
    const rawTimeout = Number(args?.timeoutMs);
    const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout >= 10
      ? Math.min(5 * 60 * 1000, Math.floor(rawTimeout))
      : 5 * 60 * 1000;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      releaseLock();
      if (workspaceQueues.get(cwdRoot) === tail) workspaceQueues.delete(cwdRoot);
    };
    const safetyTimer = setTimeout(() => {
      const dangling = activeTxs.get(txId);
      if (!dangling || dangling.settled) return;
      dangling.abortedByTimeout = true;
      timedOutTxs.add(txId);
      if (timedOutTxs.size > 64) {
        const oldest = timedOutTxs.values().next().value;
        if (oldest) timedOutTxs.delete(oldest);
      }
      rollbackTxRecord(dangling);
    }, timeoutMs);
    safetyTimer.unref();
    const tx: ActiveTx = {
      txId,
      cwdRoot,
      restricted: isRestricted(ctx),
      files: new Map(),
      release,
      settled: false,
      abortedByTimeout: false,
      safetyTimer,
    };
    activeTxs.set(txId, tx);
    return { ok: true, txId };
  });

  bridge.set("tx.capture", async (args) => {
    const txId = String(args?.txId ?? "");
    const tx = getActiveTxOrThrow(txId);
    const target = resolveWorkspaceFile(tx.cwdRoot, String(args?.path ?? ""), tx.restricted);
    if (args?.phase === "after") {
      const rec = tx.files.get(target);
      if (!rec) throw new Error(`Uncaptured transaction file '${args?.path}'`);
      rec.afterMutationSha256 = existsSync(target) ? sha256(readFileSync(target)) : null;
      return { ok: true, txId, path: target, recorded: true };
    }
    if (!tx.files.has(target)) {
      if (existsSync(target)) {
        const beforeBytes = readFileSync(target);
        tx.files.set(target, {
          path: target,
          existed: true,
          beforeBytes,
          beforeSha256: sha256(beforeBytes),
          afterMutationSha256: undefined,
        });
      } else {
        tx.files.set(target, {
          path: target,
          existed: false,
          beforeBytes: undefined,
          beforeSha256: undefined,
          afterMutationSha256: undefined,
        });
      }
    }
    return { ok: true, txId, path: target, existed: tx.files.get(target)!.existed };
  });

  bridge.set("tx.commit", async (args) => {
    const txId = String(args?.txId ?? "");
    const tx = getActiveTxOrThrow(txId);
    finalizeTx(tx);
    return { ok: true, txId, committed: true };
  });

  bridge.set("tx.rollback", async (args) => {
    const txId = String(args?.txId ?? "");
    const tx = getActiveTxOrThrow(txId);
    const rollbackErrors = rollbackTxRecord(tx);
    if (rollbackErrors.length > 0) {
      return { ok: false, txId, rollbackErrors, error: rollbackErrors.join("; ") };
    }
    return { ok: true, txId, rolledBack: true };
  });


  bridge.set("tx.normalizeEdit", async (args) => {
    try {
      const normalized = normalizeEditArgs(args);
      if (!normalized || typeof normalized !== "object" || typeof (normalized as any).input !== "string") {
        return { ok: false, error: "tx.edit requires a canonical patch string or valid structured edit object." };
      }
      return { ok: true, normalized };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  const FS_READ_MAX_BYTES = 16 * 1024 * 1024;
  const FS_RESPONSE_MAX_BYTES = 4 * 1024 * 1024;
  const compileLineFilter = (raw: unknown): ((line: string) => boolean) | undefined => {
    if (typeof raw !== "string" || raw.length === 0) return undefined;
    const slashMatch = /^\/(.+)\/([a-z]*)$/.exec(raw);
    if (slashMatch) {
      const safeFlags = slashMatch[2]!.replace(/[gy]/g, "");
      try {
        const re = new RegExp(slashMatch[1]!, safeFlags);
        return (line: string) => re.test(line);
      } catch {
        return (line: string) => line.includes(raw);
      }
    }
    try {
      const re = new RegExp(raw);
      return (line: string) => re.test(line);
    } catch {
      return (line: string) => line.includes(raw);
    }
  };
  const streamWorkspaceLines = (
    target: string,
    maxBytes: number,
    onLine: (lineNumber: number, text: string) => void,
  ): Promise<{ totalLines: number; hitByteCap: boolean }> =>
    new Promise((resolvePromise, rejectPromise) => {
      const stream = createReadStream(target, { highWaterMark: 64 * 1024 });
      const decoder = new StringDecoder("utf8");
      let bytesRead = 0;
      let hitByteCap = false;
      let totalLines = 0;
      let pending = "";
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        pending += decoder.end();
        if (pending.length > 0) {
          totalLines++;
          onLine(totalLines, pending.endsWith("\r") ? pending.slice(0, -1) : pending);
        }
        resolvePromise({ totalLines, hitByteCap });
      };
      const emitCompleteLines = () => {
        let nlIdx = pending.indexOf("\n");
        while (nlIdx >= 0) {
          const rawLine = pending.slice(0, nlIdx);
          pending = pending.slice(nlIdx + 1);
          totalLines++;
          onLine(totalLines, rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine);
          nlIdx = pending.indexOf("\n");
        }
      };
      stream.on("data", (chunk: Buffer | string) => {
        if (settled) return;
        const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        const remaining = maxBytes - bytesRead;
        if (remaining <= 0) {
          hitByteCap = true;
          stream.destroy();
          finish();
          return;
        }
        if (buf.length > remaining) {
          bytesRead += remaining;
          hitByteCap = true;
          pending += decoder.write(buf.subarray(0, remaining));
          emitCompleteLines();
          stream.destroy();
          finish();
          return;
        }
        bytesRead += buf.length;
        pending += decoder.write(buf);
        emitCompleteLines();
      });
      stream.on("error", (err) => {
        if (settled) return;
        settled = true;
        rejectPromise(err);
      });
      stream.on("end", finish);
      stream.on("close", () => {
        if (hitByteCap) finish();
      });
    });
  const resolveReadableWorkspaceFile = (ctx: any, rawPath: unknown): { target: string } | { error: string } => {
    const unwrapped = rawPath && typeof rawPath === "object" && "path" in (rawPath as Record<string, unknown>)
      ? (rawPath as Record<string, unknown>).path
      : rawPath;
    let strPath = String(unwrapped ?? "").trim();
    if (!strPath) return { error: "File path must be non-empty" };
    if (strPath.startsWith("file://")) {
      try { strPath = fileURLToPath(strPath); } catch {}
    }
    if (isSecretWorkspacePath(strPath) || isDotGitInternalPath(strPath) || isSensitiveSystemPath(strPath)) {
      return { error: `Refused to read secret/credential file: ${strPath}` };
    }
    let cwdRoot: string;
    try {
      cwdRoot = canonicalCwd(ctx);
    } catch {
      cwdRoot = resolve(ctx?.cwd || process.cwd());
    }
    const home = homedir();
    const expanded = strPath === "~"
      ? home
      : strPath.startsWith("~/") || strPath.startsWith("~\\")
        ? join(home, strPath.slice(2))
        : strPath.startsWith("$HOME/") || strPath.startsWith("$HOME\\")
          ? join(home, strPath.slice(6))
          : strPath.startsWith("${HOME}/") || strPath.startsWith("${HOME}\\")
            ? join(home, strPath.slice(8))
            : strPath;
    let candidate: string;
    if (isAbsolute(expanded)) {
      candidate = resolve(expanded);
    } else {
      candidate = resolve(cwdRoot, expanded);
      if (!existsSync(candidate) && (expanded.startsWith(".pi/agent/sessions/") || expanded.startsWith(".pi\\agent\\sessions\\"))) {
        const homeCandidate = resolve(home, expanded);
        if (existsSync(homeCandidate)) candidate = homeCandidate;
      }
    }
    if (isSecretWorkspacePath(candidate) || isDotGitInternalPath(candidate) || isSensitiveSystemPath(candidate)) {
      return { error: `Refused to read secret/credential file: ${strPath}` };
    }
    if (!existsSync(candidate)) return { error: `File not found: ${strPath}` };
    let target: string;
    try {
      target = realpathSync(candidate);
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
    if (isSecretWorkspacePath(target) || isDotGitInternalPath(target) || isSensitiveSystemPath(target)) {
      return { error: `Refused to read secret/credential file: ${strPath}` };
    }
    let st;
    try { st = statSync(target); } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
    if (!st.isFile()) return { error: `Path is not a regular file: ${strPath}` };
    return { target };
  };

  bridge.set("fs.readLines", async (args, ctx) => {
    const resolved = resolveReadableWorkspaceFile(ctx, args?.path);
    if ("error" in resolved) return { ok: false, error: resolved.error };
    const rawStart = Number(args?.start);
    const start = Number.isFinite(rawStart) && rawStart >= 1 ? Math.floor(rawStart) : 1;
    const hasLimit = args?.limit !== undefined && args?.limit !== null;
    const rawLimit = Number(args?.limit);
    const limit = hasLimit && Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.floor(rawLimit) : Number.POSITIVE_INFINITY;
    const hasTail = args?.tail !== undefined && args?.tail !== null;
    const rawTail = hasTail ? Number(args?.tail) : undefined;
    if (hasTail && (!Number.isFinite(rawTail) || (rawTail as number) < 1)) {
      return { ok: false, error: "fs.readLines tail must be a positive integer (>= 1)" };
    }
    const tail = hasTail ? Math.floor(rawTail as number) : undefined;
    const filter = compileLineFilter(args?.pattern ?? args?.grep);
    const lines: Array<{ line: number; text: string }> = [];
    let responseBytes = 0;
    let truncated = false;
    try {
      if (tail !== undefined) {
        const ring: Array<{ line: number; text: string }> = [];
        const { totalLines, hitByteCap } = await streamWorkspaceLines(resolved.target, FS_READ_MAX_BYTES, (lineNumber, text) => {
          if (lineNumber < start) return;
          if (filter && !filter(text)) return;
          ring.push({ line: lineNumber, text });
          if (ring.length > tail) ring.shift();
        });
        const kept: Array<{ line: number; text: string }> = [];
        for (let i = ring.length - 1; i >= 0; i--) {
          const item = ring[i]!;
          const entryBytes = Buffer.byteLength(item.text, "utf8") + 24;
          if (kept.length > 0 && responseBytes + entryBytes > FS_RESPONSE_MAX_BYTES) {
            truncated = true;
            break;
          }
          kept.push(item);
          responseBytes += entryBytes;
        }
        kept.reverse();
        return { totalLines, lines: kept, complete: !truncated && !hitByteCap };
      }
      const { totalLines, hitByteCap } = await streamWorkspaceLines(resolved.target, FS_READ_MAX_BYTES, (lineNumber, text) => {
        if (lineNumber < start) return;
        if (filter && !filter(text)) return;
        const entryBytes = Buffer.byteLength(text, "utf8") + 24;
        if (lines.length < limit && responseBytes + entryBytes <= FS_RESPONSE_MAX_BYTES) {
          lines.push({ line: lineNumber, text });
          responseBytes += entryBytes;
        } else {
          truncated = true;
        }
      });
      return { totalLines, lines, complete: !truncated && !hitByteCap };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  const JSONL_OPAQUE_MIN_LEN = 240;
  const JSONL_OPAQUE_FIELD_RE = /^(?:thought_?signature|encrypted_?content|signature|encryptedData|ciphertext)$/i;
  const JSONL_CONTIGUOUS_BASE64_RE = /^(?:data:[^;,\s]+;base64,)?[A-Za-z0-9+/_=-]{241,}$/;
  const JSONL_FILE_PATH_RE = /\.(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|md|mdx|json|jsonl|txt|html|css|yml|yaml|toml|sh)$/i;
  const isJsonlOpaqueBlob = (key: string | undefined, val: string): boolean => {
    if (val.length <= JSONL_OPAQUE_MIN_LEN) return false;
    if (key && JSONL_OPAQUE_FIELD_RE.test(key)) return true;
    if (!JSONL_CONTIGUOUS_BASE64_RE.test(val)) return false;
    if (val.startsWith("data:") && val.includes(";base64,")) return true;
    if (JSONL_FILE_PATH_RE.test(val)) return false;
    if (val.includes("/") && val.split("/").length >= 12) {
      if (!/[A-Z]/.test(val) || !/[0-9+=]/.test(val)) return false;
    }
    return true;
  };
  const collapseJsonlOpaqueValue = (val: unknown, fieldKey?: string): unknown => {
    if (typeof val === "string") {
      return isJsonlOpaqueBlob(fieldKey, val)
        ? `[${fieldKey || "base64"} ${val.length}ch omitted — pass raw:true for verbatim]`
        : val;
    }
    if (Array.isArray(val)) return val.map((item) => collapseJsonlOpaqueValue(item, undefined));
    if (val && typeof val === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        out[k] = collapseJsonlOpaqueValue(v, k);
      }
      return out;
    }
    return val;
  };

  bridge.set("fs.readJsonl", async (args, ctx) => {
    const resolved = resolveReadableWorkspaceFile(ctx, args?.path);
    if ("error" in resolved) return { ok: false, error: resolved.error };
    const rawStart = Number(args?.start);
    const start = Number.isFinite(rawStart) && rawStart >= 1 ? Math.floor(rawStart) : 1;
    const hasLimit = args?.limit !== undefined && args?.limit !== null;
    const rawLimit = Number(args?.limit);
    const limit = hasLimit && Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.floor(rawLimit) : Number.POSITIVE_INFINITY;
    const hasTail = args?.tail !== undefined && args?.tail !== null;
    const rawTail = hasTail ? Number(args?.tail) : undefined;
    if (hasTail && (!Number.isFinite(rawTail) || (rawTail as number) < 1)) {
      return { ok: false, error: "fs.readJsonl tail must be a positive integer (>= 1)" };
    }
    const tail = hasTail ? Math.floor(rawTail as number) : undefined;
    const rawMode = args?.raw === true;
    const filter = compileLineFilter(args?.pattern ?? args?.grep);
    const rows: Array<{ line: number; data: any }> = [];
    let parseErrors = 0;
    let responseBytes = 0;
    let truncated = false;
    try {
      if (tail !== undefined) {
        const ring: Array<{ line: number; text: string }> = [];
        const { totalLines, hitByteCap } = await streamWorkspaceLines(resolved.target, FS_READ_MAX_BYTES, (lineNumber, text) => {
          if (lineNumber < start) return;
          if (text.trim() === "") return;
          if (filter && !filter(text)) return;
          ring.push({ line: lineNumber, text });
          if (ring.length > tail) ring.shift();
        });
        const parsedRing: Array<{ line: number; data: any; bytes: number }> = [];
        for (const item of ring) {
          let data: any;
          try {
            data = JSON.parse(item.text);
          } catch {
            parseErrors++;
            continue;
          }
          if (!rawMode) data = collapseJsonlOpaqueValue(data);
          const serializedLen = rawMode ? Buffer.byteLength(item.text, "utf8") : Buffer.byteLength(JSON.stringify(data), "utf8");
          parsedRing.push({ line: item.line, data, bytes: serializedLen + 24 });
        }
        const kept: Array<{ line: number; data: any }> = [];
        for (let i = parsedRing.length - 1; i >= 0; i--) {
          const item = parsedRing[i]!;
          if (kept.length > 0 && responseBytes + item.bytes > FS_RESPONSE_MAX_BYTES) {
            truncated = true;
            break;
          }
          kept.push({ line: item.line, data: item.data });
          responseBytes += item.bytes;
        }
        kept.reverse();
        return { totalLines, rows: kept, parseErrors, complete: !truncated && !hitByteCap };
      }
      const { totalLines, hitByteCap } = await streamWorkspaceLines(resolved.target, FS_READ_MAX_BYTES, (lineNumber, text) => {
        if (lineNumber < start) return;
        if (text.trim() === "") return;
        if (filter && !filter(text)) return;
        let data: any;
        try {
          data = JSON.parse(text);
        } catch {
          parseErrors++;
          return;
        }
        if (!rawMode) data = collapseJsonlOpaqueValue(data);
        const entryBytes = (rawMode ? Buffer.byteLength(text, "utf8") : Buffer.byteLength(JSON.stringify(data), "utf8")) + 24;
        if (rows.length < limit && responseBytes + entryBytes <= FS_RESPONSE_MAX_BYTES) {
          rows.push({ line: lineNumber, data });
          responseBytes += entryBytes;
        } else {
          truncated = true;
        }
      });
      return { totalLines, rows, parseErrors, complete: !truncated && !hitByteCap };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  const FS_READ_JSON_MAX_BYTES = 16 * 1024 * 1024;
  bridge.set("fs.read", async (args, ctx) => {
    const resolved = resolveReadableWorkspaceFile(ctx, args?.path);
    if ("error" in resolved) return { ok: false, error: resolved.error };
    try {
      const st = statSync(resolved.target);
      if (st.size > FS_READ_JSON_MAX_BYTES) {
        return { ok: false, error: `File exceeds ${FS_READ_JSON_MAX_BYTES} byte limit (${st.size} bytes): ${args?.path}` };
      }
      const raw = readFileSync(resolved.target, "utf8");
      return { ok: true, text: redactSourceSafeSecretsText(raw) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  bridge.set("fs.readJson", async (args, ctx) => {
    const resolved = resolveReadableWorkspaceFile(ctx, args?.path);
    if ("error" in resolved) return { ok: false, error: resolved.error };
    try {
      const st = statSync(resolved.target);
      if (st.size > FS_READ_JSON_MAX_BYTES) {
        return { ok: false, error: `JSON file exceeds ${FS_READ_JSON_MAX_BYTES} byte limit (${st.size} bytes): ${args?.path}` };
      }
      const raw = readFileSync(resolved.target, "utf8");
      const parsed = JSON.parse(raw);
      return { ok: true, value: redactSecretsValue(parsed) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  const isWithinAllowedStatRoot = (target: string, roots: string[]): boolean =>
    roots.some((root) => target === root || target.startsWith(root.endsWith(sep) ? root : `${root}${sep}`));

  bridge.set("fs.statBatch", async (args, ctx) => {
    const rawPaths = Array.isArray(args?.paths)
      ? args.paths
      : (args?.path !== undefined ? [args.path] : []);
    const cappedPaths = rawPaths.slice(0, 10_000);
    let cwdRoot: string;
    try { cwdRoot = canonicalCwd(ctx); } catch { cwdRoot = resolve(ctx?.cwd || process.cwd()); }
    const results = cappedPaths.map((rawPath: unknown) => {
      let strPath = String(rawPath ?? "").trim();
      if (!strPath) {
        return { path: strPath, exists: false, isFile: false, isDir: false, size: 0, mtimeMs: 0, refused: true, error: "File path must be non-empty" };
      }
      const origPath = strPath;
      if (strPath.startsWith("file://")) {
        try { strPath = fileURLToPath(strPath); } catch {}
      }
      if (isSecretWorkspacePath(strPath) || isForbiddenSecretDir(strPath) || isSensitiveSystemPath(strPath)) {
        return { path: origPath, exists: false, isFile: false, isDir: false, size: 0, mtimeMs: 0, refused: true, error: `Refused to stat secret/credential file: ${origPath}` };
      }
      const home = homedir();
      const expanded = strPath === "~"
        ? home
        : strPath.startsWith("~/") || strPath.startsWith("~\\")
          ? join(home, strPath.slice(2))
          : strPath.startsWith("$HOME/") || strPath.startsWith("$HOME\\")
            ? join(home, strPath.slice(6))
            : strPath.startsWith("${HOME}/") || strPath.startsWith("${HOME}\\")
              ? join(home, strPath.slice(8))
              : strPath;
      const candidate = isAbsolute(expanded) ? resolve(expanded) : resolve(cwdRoot, expanded);
      if (isSecretWorkspacePath(candidate) || isForbiddenSecretDir(candidate) || isSensitiveSystemPath(candidate)) {
        return { path: origPath, exists: false, isFile: false, isDir: false, size: 0, mtimeMs: 0, refused: true, error: `Refused to stat secret/credential file: ${origPath}` };
      }
      if (!existsSync(candidate)) {
        return { path: origPath, exists: false, isFile: false, isDir: false, size: 0, mtimeMs: 0 };
      }
      let target: string;
      try {
        target = realpathSync(candidate);
      } catch (err) {
        return { path: origPath, exists: false, isFile: false, isDir: false, size: 0, mtimeMs: 0, error: err instanceof Error ? err.message : String(err) };
      }
      if (isSecretWorkspacePath(target) || isForbiddenSecretDir(target) || isSensitiveSystemPath(target)) {
        return { path: origPath, exists: false, isFile: false, isDir: false, size: 0, mtimeMs: 0, refused: true, error: `Refused to stat secret/credential file: ${origPath}` };
      }
      try {
        const st = statSync(target);
        return {
          path: origPath,
          exists: true,
          isFile: st.isFile(),
          isDir: st.isDirectory(),
          size: st.size,
          mtimeMs: st.mtimeMs,
        };
      } catch (err) {
        return { path: origPath, exists: false, isFile: false, isDir: false, size: 0, mtimeMs: 0, error: err instanceof Error ? err.message : String(err) };
      }
    });
    return { ok: true, results };
  });

  const resolveReadablePathAnyType = (ctx: any, rawPath: unknown): { target: string; isDir: boolean; isFile: boolean; displayPath: string } | { error: string } => {
    const unwrapped = rawPath && typeof rawPath === "object" && "path" in (rawPath as Record<string, unknown>)
      ? (rawPath as Record<string, unknown>).path
      : rawPath;
    let strPath = String(unwrapped ?? "").trim();
    if (!strPath) return { error: "Path must be non-empty" };
    if (strPath.startsWith("file://")) {
      try { strPath = fileURLToPath(strPath); } catch {}
    }
    if (isSecretWorkspacePath(strPath) || isForbiddenSecretDir(strPath) || isDotGitInternalPath(strPath) || isSensitiveSystemPath(strPath)) {
      return { error: `Refused to access secret/sensitive path: ${strPath}` };
    }
    let cwdRoot: string;
    try { cwdRoot = canonicalCwd(ctx); } catch { cwdRoot = resolve(ctx?.cwd || process.cwd()); }
    const home = homedir();
    const expanded = strPath === "~"
      ? home
      : strPath.startsWith("~/") || strPath.startsWith("~\\")
        ? join(home, strPath.slice(2))
        : strPath.startsWith("$HOME/") || strPath.startsWith("$HOME\\")
          ? join(home, strPath.slice(6))
          : strPath.startsWith("${HOME}/") || strPath.startsWith("${HOME}\\")
            ? join(home, strPath.slice(8))
            : strPath;
    const candidate = isAbsolute(expanded) ? resolve(expanded) : resolve(cwdRoot, expanded);
    if (isSecretWorkspacePath(candidate) || isForbiddenSecretDir(candidate) || isDotGitInternalPath(candidate) || isSensitiveSystemPath(candidate)) {
      return { error: `Refused to access secret/sensitive path: ${strPath}` };
    }
    if (!existsSync(candidate)) return { error: `Path not found: ${strPath}` };
    let target: string;
    try { target = realpathSync(candidate); } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
    if (isSecretWorkspacePath(target) || isForbiddenSecretDir(target) || isDotGitInternalPath(target) || isSensitiveSystemPath(target)) {
      return { error: `Refused to access secret/sensitive path: ${strPath}` };
    }
    try {
      const st = statSync(target);
      const rel = isWithinAllowedStatRoot(target, [cwdRoot]) ? (relative(cwdRoot, target) || ".") : target;
      return { target, isDir: st.isDirectory(), isFile: st.isFile(), displayPath: rel };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  };

  bridge.set("fs.readdir", async (args, ctx) => {
    const rawPath = typeof args?.path === "string" && args.path.trim() ? args.path.trim() : ".";
    const resolved = resolveReadablePathAnyType(ctx, rawPath);
    if ("error" in resolved) return { ok: false, error: resolved.error };
    if (!resolved.isDir) return { ok: false, error: `Path is not a directory: ${rawPath}` };
    try {
      const withFileTypes = args?.withFileTypes === true;
      const dirents = readdirSync(resolved.target, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name));
      if (withFileTypes) {
        return {
          ok: true,
          path: resolved.displayPath,
          entries: dirents.map((d) => ({
            name: d.name,
            isFile: d.isFile(),
            isDir: d.isDirectory(),
            isSymlink: d.isSymbolicLink(),
          })),
        };
      }
      return {
        ok: true,
        path: resolved.displayPath,
        entries: dirents.map((d) => d.name),
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  bridge.set("fs.mkdir", async (args, ctx) => {
    if (isRestricted(ctx)) {
      return { ok: false, error: "fs.mkdir is refused in restricted read-only mode" };
    }
    try {
      const rawPath = typeof args?.path === "string" ? args.path.trim() : "";
      if (!rawPath) return { ok: false, error: "fs.mkdir requires a non-empty path" };
      const baseCwd = ctx?.cwd ? String(ctx.cwd) : process.cwd();
      const checked = assertSafeWorkspaceWritePath(rawPath, baseCwd, { restricted: isRestricted(ctx), ctx });
      const alreadyExisted = existsSync(checked.absPath);
      const recursive = args?.recursive !== false;
      mkdirSync(checked.absPath, { recursive });
      return { ok: true, path: checked.relPath, created: !alreadyExisted };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  bridge.set("fs.copy", async (args, ctx) => {
    if (isRestricted(ctx)) {
      return { ok: false, error: "fs.copy is refused in restricted read-only mode" };
    }
    try {
      const rawSrc = typeof args?.src === "string" ? args.src.trim() : "";
      const rawDest = typeof args?.dest === "string" ? args.dest.trim() : "";
      if (!rawSrc || !rawDest) return { ok: false, error: "fs.copy(src, dest) requires non-empty src and dest paths" };
      const srcResolved = resolveReadablePathAnyType(ctx, rawSrc);
      if ("error" in srcResolved) return { ok: false, error: srcResolved.error };
      const baseCwd = ctx?.cwd ? String(ctx.cwd) : process.cwd();
      const checkedDest = assertSafeWorkspaceWritePath(rawDest, baseCwd, { restricted: isRestricted(ctx), ctx });
      const overwrite = args?.overwrite !== false;
      if (!overwrite && existsSync(checkedDest.absPath)) {
        return { ok: false, error: `Destination already exists: ${rawDest}` };
      }
      mkdirSync(dirname(checkedDest.absPath), { recursive: true });
      if (srcResolved.isDir) {
        if (args?.recursive === false) {
          return { ok: false, error: `Source is a directory; pass { recursive: true } to copy: ${rawSrc}` };
        }
        cpSync(srcResolved.target, checkedDest.absPath, {
          recursive: true,
          force: overwrite,
          dereference: false,
          filter: (p) => !isSecretWorkspacePath(p) && !isForbiddenSecretDir(p) && !isDotGitInternalPath(p) && !isSensitiveSystemPath(p),
        });
        return { ok: true, src: srcResolved.displayPath, dest: checkedDest.relPath, type: "dir" };
      }
      const tmpPath = `${checkedDest.absPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
      try {
        copyFileSync(srcResolved.target, tmpPath);
        renameSync(tmpPath, checkedDest.absPath);
      } catch (copyErr) {
        try { rmSync(tmpPath, { force: true }); } catch {}
        throw copyErr;
      }
      const bytes = statSync(checkedDest.absPath).size;
      return { ok: true, src: srcResolved.displayPath, dest: checkedDest.relPath, type: "file", bytes };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  bridge.set("fs.write", async (args, ctx) => {
    if (isRestricted(ctx)) {
      return { ok: false, error: "fs.write is refused in restricted read-only mode" };
    }
    try {
      const rawPath = typeof args?.path === "string" ? args.path.trim() : "";
      if (!rawPath) return { ok: false, error: "fs.write(path, content) requires a non-empty path" };
      if (typeof args?.content !== "string") {
        return { ok: false, error: "fs.write(path, content) requires string content" };
      }
      const content = args.content;
      const baseCwd = ctx?.cwd ? String(ctx.cwd) : process.cwd();
      const checked = assertSafeWorkspaceWritePath(rawPath, baseCwd, { restricted: isRestricted(ctx), ctx });
      if (args?.allowRedacted !== true && containsHarnessRedactedSentinel(content)) {
        const nextSentinelCount = countHarnessRedactedSentinels(content);
        let preExistingCount = 0;
        try {
          if (existsSync(checked.absPath) && statSync(checked.absPath).isFile()) {
            preExistingCount = countHarnessRedactedSentinels(readFileSync(checked.absPath, "utf8"));
          }
        } catch {}
        if (nextSentinelCount > preExistingCount) {
          return {
            ok: false,
            error: `fs.write refused: content for '${rawPath}' contains a harness '[REDACTED]' sentinel that was not in the original file (preventing accidental source corruption). Pass { allowRedacted: true } if intentional.`,
          };
        }
      }
      mkdirSync(dirname(checked.absPath), { recursive: true });
      const tmpPath = `${checked.absPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
      try {
        writeFileSync(tmpPath, content, { encoding: "utf8" });
        renameSync(tmpPath, checked.absPath);
      } catch (writeErr) {
        try { rmSync(tmpPath, { force: true }); } catch {}
        throw writeErr;
      }
      const withoutBom = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
      const normalizedForHash = withoutBom.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/[ \t\r]+(?=\n|$)/g, "");
      let hash = createHash("sha256").update(normalizedForHash).digest("hex").slice(0, 8).toUpperCase();
      const snapBridge = (globalThis as Record<symbol, any>)[Symbol.for("pi.agent.jeito.snapshotAuthority.v1")];
      if (snapBridge && typeof snapBridge.recordSnapshotAuthority === "function") {
        try {
          const realDest = realpathSync(checked.absPath);
          const lineCount = content === "" ? 0 : content.split(/\r?\n/).length;
          const seenLines = Array.from({ length: lineCount }, (_, idx) => idx + 1);
          const rec = snapBridge.recordSnapshotAuthority(realDest, content, seenLines);
          if (typeof rec?.tag === "string" && rec.tag) hash = rec.tag.toUpperCase();
        } catch {}
      }
      return {
        ok: true,
        path: checked.relPath,
        hash,
        bytes: Buffer.byteLength(content, "utf8"),
        lines: content === "" ? 0 : content.split(/\r?\n/).length,
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  bridge.set("fs.rm", async (args, ctx) => {
    try {
      const rawPath = typeof args?.path === "string" ? args.path.trim() : "";
      if (!rawPath) return { ok: false, error: "fs.rm(path, opts?) requires a non-empty path" };
      const baseCwd = ctx?.cwd ? String(ctx.cwd) : process.cwd();
      const resolved = isAbsolute(rawPath) ? resolve(rawPath) : resolve(baseCwd, rawPath);
      rmSync(resolved, {
        ...(args?.recursive === true ? { recursive: true } : {}),
        ...(args?.force === true ? { force: true } : {}),
        ...(typeof args?.maxRetries === "number" ? { maxRetries: args.maxRetries } : {}),
        ...(typeof args?.retryDelay === "number" ? { retryDelay: args.retryDelay } : {}),
      });
      return { ok: true, path: rawPath, resolved };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  bridge.set("fs.writeJsonAtomic", async (args, ctx, signal) => {
    try {
      const rawPath = typeof args?.path === "string" ? args.path.trim() : "";
      if (!rawPath) return { ok: false, error: "fs.updateJson requires a non-empty file path" };
      const baseCwd = ctx?.cwd ? String(ctx.cwd) : process.cwd();
      const checked = assertSafeWorkspaceWritePath(rawPath, baseCwd, { restricted: isRestricted(ctx), ctx });
      const destAbs = checked.absPath;
      const relPath = checked.relPath;
      let finalText: string;
      let updatedKeys: string[] = [];
      let changes: JsonLeafChange[] | undefined;
      let totalLeafChanges: number | undefined;

      if (typeof args?.nextJson === "string" || args?.nextDoc !== undefined) {
        if (!existsSync(destAbs)) {
          return { ok: false, error: `ENOENT: no such file or directory, open '${rawPath}'` };
        }
        const rawDiskText = readFileSync(destAbs, "utf8");
        const rawBefore = JSON.parse(rawDiskText);
        const redactedBefore = redactSecretsValue(rawBefore);
        const mutatedAfter = typeof args?.nextJson === "string" ? JSON.parse(args.nextJson) : args.nextDoc;
        const mergedRes = mergeSecretPreservingJson(rawBefore, redactedBefore, mutatedAfter, {
          allowRedactedWrite: args?.allowRedactedWrite === true,
        });
        const fmt = detectJsonFormatting(rawDiskText);
        let serialized = JSON.stringify(mergedRes.merged, null, fmt.indent);
        if (serialized === undefined) {
          return { ok: false, error: "fs.updateJson mutator produced a non-JSON value (undefined)" };
        }
        if (fmt.eol === "\r\n") serialized = serialized.replace(/\n/g, "\r\n");
        if (fmt.hasTrailingNl) serialized += fmt.eol;
        finalText = serialized;
        updatedKeys = mergedRes.updatedKeys;
        changes = mergedRes.changes;
        totalLeafChanges = mergedRes.totalLeafChanges;
      } else if (typeof args?.text === "string") {
        finalText = args.text;
        // Verify output is valid JSON before touching disk
        JSON.parse(finalText);
        updatedKeys = Array.isArray(args?.updatedKeys)
          ? args.updatedKeys.map((k: unknown) => String(k))
          : [];
      } else {
        return { ok: false, error: "fs.writeJsonAtomic requires nextJson or serialized JSON text" };
      }
      mkdirSync(dirname(destAbs), { recursive: true });
      const tmpPath = `${destAbs}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
      try {
        writeFileSync(tmpPath, finalText, { encoding: "utf8" });
        renameSync(tmpPath, destAbs);
      } catch (err) {
        try { rmSync(tmpPath, { force: true }); } catch {}
        throw err;
      }
      // Compute SnapshotStore-compatible normalized SHA-256 8-hex hash & seed SnapshotStore
      const withoutBom = finalText.charCodeAt(0) === 0xfeff ? finalText.slice(1) : finalText;
      const normalizedForHash = withoutBom.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/[ \t\r]+(?=\n|$)/g, "");
      let hash = createHash("sha256").update(normalizedForHash).digest("hex").slice(0, 8).toUpperCase();
      if (typeof ctx?.executeTool === "function") {
        try {
          const readRes = await ctx.executeTool("read", { path: `${relPath}:1..5` }, { signal, insideCodemode: true });
          const inner = readRes && typeof readRes === "object" && "result" in readRes ? readRes.result : readRes;
          const scHash = inner?.structuredContent?.hash ?? inner?.details?.hash;
          if (typeof scHash === "string" && /^[0-9A-Fa-f]{6,16}$/.test(scHash)) {
            hash = scHash.toUpperCase();
          } else if (Array.isArray(inner?.content)) {
            const txt = inner.content.filter((b: any) => b?.type === "text").map((b: any) => b.text).join("\n");
            const m = /^\[[^\n#\]]+#([0-9A-Fa-f]{6,16})\]/m.exec(txt);
            if (m?.[1]) hash = m[1].toUpperCase();
          }
        } catch {}
      }
      return {
        ok: true,
        path: relPath,
        hash,
        bytes: Buffer.byteLength(finalText, "utf8"),
        updatedKeys,
        ...(changes !== undefined ? { changes, totalLeafChanges } : {}),
      };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // v88: Atomic multi-file fs.transform writer with pre-disk syntax validation + rollback + SnapshotStore #HASH seeding
  const validateCodeSyntaxForTransform = (filePath: string, source: string): { ok: true } | { ok: false; line: number; column: number; message: string } => {
    const ext = extname(filePath).toLowerCase();
    if (ext === ".json") {
      try {
        JSON.parse(source);
        return { ok: true };
      } catch (err) {
        return { ok: false, line: 1, column: 1, message: err instanceof Error ? err.message : String(err) };
      }
    }
    const tsKindMap: Record<string, ts.ScriptKind> = {
      ".ts": ts.ScriptKind.TS,
      ".mts": ts.ScriptKind.TS,
      ".cts": ts.ScriptKind.TS,
      ".tsx": ts.ScriptKind.TSX,
      ".js": ts.ScriptKind.JS,
      ".mjs": ts.ScriptKind.JS,
      ".cjs": ts.ScriptKind.JS,
      ".jsx": ts.ScriptKind.JSX,
    };
    const kind = tsKindMap[ext];
    if (kind !== undefined) {
      const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, kind);
      const diags = (sf as unknown as { parseDiagnostics?: readonly ts.DiagnosticWithLocation[] }).parseDiagnostics ?? [];
      if (diags.length > 0) {
        const d = diags[0]!;
        const pos = typeof d.start === "number" ? sf.getLineAndCharacterOfPosition(d.start) : { line: 0, character: 0 };
        return {
          ok: false,
          line: pos.line + 1,
          column: pos.character + 1,
          message: ts.flattenDiagnosticMessageText(d.messageText, " "),
        };
      }
      return { ok: true };
    }
    if (ext === ".py") {
      const pyRes = spawnSync("python3", ["-c", "import ast, sys; ast.parse(sys.stdin.read())"], {
        input: source,
        encoding: "utf8",
        timeout: 3000,
      });
      if (pyRes.status !== 0 && !pyRes.error) {
        const msg = (pyRes.stderr || pyRes.stdout || "Python syntax error").trim().split(/\r?\n/).slice(-2).join(" ");
        return { ok: false, line: 1, column: 1, message: msg };
      }
    }
    return { ok: true };
  };

  bridge.set("fs.writeBatchAtomic", async (args, ctx, signal) => {
    try {
      const rawEdits = Array.isArray(args?.edits) ? args.edits : [];
      if (rawEdits.length === 0) return { ok: true, files: [], modified: 0 };
      const baseCwd = ctx?.cwd ? String(ctx.cwd) : process.cwd();
      const allowSyntax = args?.allowSyntax === true;
      const dryRun = args?.dryRun === true;

      const prepared: Array<{ relPath: string; destAbs: string; before: string; after: string }> = [];
      const syntaxErrors: Array<{ path: string; line: number; column: number; message: string }> = [];

      for (const item of rawEdits) {
        const rawPath = typeof item?.path === "string" ? item.path.trim() : "";
        if (!rawPath) return { ok: false, rolledBack: true, error: "fs.transform edit missing path" };
        const checked = assertSafeWorkspaceWritePath(rawPath, baseCwd, { restricted: isRestricted(ctx), ctx });
        const after = typeof item?.after === "string" ? item.after : "";
        const before = existsSync(checked.absPath) ? readFileSync(checked.absPath, "utf8") : (typeof item?.before === "string" ? item.before : "");
        if (!allowSyntax) {
          const beforeCheck = validateCodeSyntaxForTransform(checked.relPath, before);
          const afterCheck = validateCodeSyntaxForTransform(checked.relPath, after);
          if (!afterCheck.ok && beforeCheck.ok) {
            syntaxErrors.push({ path: checked.relPath, line: afterCheck.line, column: afterCheck.column, message: afterCheck.message });
          }
        }
        prepared.push({ relPath: checked.relPath, destAbs: checked.absPath, before, after });
      }

      if (syntaxErrors.length > 0) {
        const first = syntaxErrors[0]!;
        return {
          ok: false,
          rolledBack: true,
          syntaxErrors,
          error: `fs.transform refused atomically (0 files written): syntax error in ${first.path}:${first.line}:${first.column} — ${first.message}`,
        };
      }

      if (dryRun) {
        return {
          ok: true,
          dryRun: true,
          modified: prepared.length,
          files: prepared.map((p) => ({
            path: p.relPath,
            bytes: Buffer.byteLength(p.after, "utf8"),
            lines: p.after.split(/\r?\n/).length,
            changed: p.after !== p.before,
          })),
        };
      }

      const written: Array<{ relPath: string; destAbs: string; before: string; existed: boolean }> = [];
      const outFiles: Array<{ path: string; hash: string; bytes: number; lines: number; changed: boolean }> = [];
      try {
        for (const p of prepared) {
          const existed = existsSync(p.destAbs);
          mkdirSync(dirname(p.destAbs), { recursive: true });
          const tmpPath = `${p.destAbs}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
          try {
            writeFileSync(tmpPath, p.after, { encoding: "utf8" });
            renameSync(tmpPath, p.destAbs);
          } catch (writeErr) {
            try { rmSync(tmpPath, { force: true }); } catch {}
            throw writeErr;
          }
          written.push({ relPath: p.relPath, destAbs: p.destAbs, before: p.before, existed });
        }
      } catch (writeErr) {
        // Roll back every file written so far to exact pre-image
        for (const w of written.reverse()) {
          try {
            if (w.existed) writeFileSync(w.destAbs, w.before, { encoding: "utf8" });
            else rmSync(w.destAbs, { force: true });
          } catch {}
        }
        return {
          ok: false,
          rolledBack: true,
          error: `fs.transform rolled back after write error: ${writeErr instanceof Error ? writeErr.message : String(writeErr)}`,
        };
      }

      for (const p of prepared) {
        const withoutBom = p.after.charCodeAt(0) === 0xfeff ? p.after.slice(1) : p.after;
        const normalizedForHash = withoutBom.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/[ \t\r]+(?=\n|$)/g, "");
        let hash = createHash("sha256").update(normalizedForHash).digest("hex").slice(0, 8).toUpperCase();
        if (typeof ctx?.executeTool === "function") {
          try {
            const readRes = await ctx.executeTool("read", { path: `${p.relPath}:1..5` }, { signal, insideCodemode: true });
            const inner = readRes && typeof readRes === "object" && "result" in readRes ? readRes.result : readRes;
            const scHash = inner?.structuredContent?.hash ?? inner?.details?.hash;
            if (typeof scHash === "string" && /^[0-9A-Fa-f]{6,16}$/.test(scHash)) {
              hash = scHash.toUpperCase();
            } else if (Array.isArray(inner?.content)) {
              const txt = inner.content.filter((b: any) => b?.type === "text").map((b: any) => b.text).join("\n");
              const m = /^\[[^\n#\]]+#([0-9A-Fa-f]{6,16})\]/m.exec(txt);
              if (m?.[1]) hash = m[1].toUpperCase();
            }
          } catch {}
        }
        outFiles.push({
          path: p.relPath,
          hash,
          bytes: Buffer.byteLength(p.after, "utf8"),
          lines: p.after.split(/\r?\n/).length,
          changed: p.after !== p.before,
        });
      }

      return { ok: true, modified: outFiles.length, files: outFiles };
    } catch (error) {
      return { ok: false, rolledBack: true, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // v88: ws.$save — zero-repo-pollution project tool persistence
  bridge.set("ws.saveTool", async (args, ctx) => {
    try {
      const baseCwd = typeof args?.cwd === "string" && args.cwd.trim()
        ? resolveEffectiveCwd(args.cwd, ctx?.cwd)
        : (ctx?.cwd ? String(ctx.cwd) : process.cwd());
      return saveWorkspaceTool(
        baseCwd,
        String(args?.name ?? ""),
        String(args?.code ?? args?.source ?? ""),
        typeof args?.doc === "string" ? args.doc : undefined,
      );
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // Restore last structuredContent for tools.<name> if an external tool_result hook (e.g. billion-context guardrail) stripped structuredContent.
  bridge.set("tool.restoreStructured", async (args) => {
    const toolName = typeof args?.tool === "string" ? args.tool : "";
    const rawText = typeof args?.rawText === "string" ? args.rawText : "";
    const details = args?.details && typeof args.details === "object" && !Array.isArray(args.details)
      ? (args.details as Record<string, unknown>)
      : undefined;
    return restoreStructuredToolPayload(toolName, args?.args, rawText, details);
  });

  // Read-only typed git.* plumbing for codemode (20s timeout, bound to ctx.cwd, zero shell interpolation).
  const GIT_SHOW_PATCH_MAX_BYTES = 32 * 1024;
  const runGitPlumbing = (
    cwd: string,
    gitArgs: string[],
    signal?: AbortSignal,
    maxBuffer = 2 * 1024 * 1024,
  ): Promise<{ ok: boolean; stdout: string; stderr: string; timedOut: boolean }> =>
    new Promise((resolvePromise) => {
      let settled = false;
      let timedOut = false;
      let stdout = "";
      let stderr = "";
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn("git", ["-c", "core.quotePath=false", ...gitArgs], {
          cwd,
          detached: process.platform !== "win32",
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        resolvePromise({ ok: false, stdout: "", stderr: err instanceof Error ? err.message : String(err), timedOut: false });
        return;
      }
      const killTree = () => {
        try {
          if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {}
      };
      child.stdout?.on("data", (chunk: Buffer | string) => {
        if (stdout.length >= maxBuffer) return;
        const s = typeof chunk === "string" ? chunk : chunk.toString("utf8");
        stdout += stdout.length + s.length > maxBuffer ? s.slice(0, maxBuffer - stdout.length) : s;
      });
      child.stderr?.on("data", (chunk: Buffer | string) => {
        if (stderr.length >= 64 * 1024) return;
        stderr += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      });
      const finish = (code: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolvePromise({ ok: !timedOut && code === 0, stdout, stderr, timedOut });
      };
      const onAbort = () => { timedOut = true; killTree(); finish(null); };
      if (signal?.aborted) { onAbort(); return; }
      signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => {
        timedOut = true;
        stderr = stderr || `git command timed out after ${GIT_QUERY_TIMEOUT_MS}ms`;
        killTree();
        finish(null);
      }, GIT_QUERY_TIMEOUT_MS);
      timer.unref?.();
      child.once("error", (err) => { stderr = err.message; finish(null); });
      child.once("close", (code) => finish(code));
    });

  const rejectFlagLike = (val: string, label: string): string => {
    const trimmed = val.trim();
    if (trimmed.startsWith("-")) throw new Error(`git ${label} must not start with '-'`);
    return trimmed;
  };

  bridge.set("git_query", async (args, ctx, signal) => {
    const action = typeof args?.action === "string" ? args.action.trim().toLowerCase() : "";
    let cwd: string;
    try {
      cwd = resolveEffectiveCwd(typeof args?.cwd === "string" ? args.cwd : undefined, ctx?.cwd);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    try {
      if (action === "status") {
        const scope = typeof args?.scope === "string" && args.scope.trim() ? args.scope.trim() : undefined;
        const statusArgs = ["status", "--porcelain=v1", "-b", "-z", "-uall", ...(scope ? ["--", scope] : [])];
        const [statusRes, headRes] = await Promise.all([
          runGitPlumbing(cwd, statusArgs, signal),
          runGitPlumbing(cwd, ["rev-parse", "--short", "HEAD"], signal),
        ]);
        if (!statusRes.ok) return { ok: false, error: statusRes.stderr.trim() || "git status failed" };
        const records = statusRes.stdout.split("\0");
        let branch = "HEAD";
        const staged: string[] = [];
        const modified: string[] = [];
        const stagedEntries: Array<{ status: string; path: string }> = [];
        const modifiedEntries: Array<{ status: string; path: string }> = [];
        const untracked: string[] = [];
        for (let i = 0; i < records.length; i++) {
          const rec = records[i];
          if (!rec) continue;
          if (i === 0 && rec.startsWith("## ")) {
            const hdr = rec.slice(3).trim();
            const unborn = /^No commits yet on (.+)$/.exec(hdr);
            if (unborn) branch = unborn[1]!.trim();
            else if (hdr.startsWith("HEAD (no branch)")) branch = "HEAD";
            else branch = hdr.split("...")[0]!.trim();
            continue;
          }
          if (rec.length < 4) continue;
          const x = rec[0]!;
          const y = rec[1]!;
          const filePath = rec.slice(3);
          if (x === "?" && y === "?") {
            untracked.push(filePath);
            continue;
          }
          if (x === "R" || x === "C" || y === "R" || y === "C") {
            i++; // consume original path record emitted by -z for renames/copies
          }
          if (x !== " " && x !== "?") {
            staged.push(filePath);
            stagedEntries.push({ status: x, path: filePath });
          }
          if (y !== " " && y !== "?") {
            modified.push(filePath);
            modifiedEntries.push({ status: y, path: filePath });
          }
        }
        const head = headRes.ok && headRes.stdout.trim() ? headRes.stdout.trim() : null;
        return {
          branch,
          head,
          clean: staged.length === 0 && modified.length === 0 && untracked.length === 0,
          staged,
          modified,
          untracked: untracked.sort(),
          stagedEntries,
          modifiedEntries,
        };
      }

      if (action === "diff") {
        const diffArgs = ["diff", "--no-color"];
        if (args?.staged === true || args?.cached === true) diffArgs.push("--cached");
        if (args?.stat === true) diffArgs.push("--stat");
        if (args?.nameOnly === true) diffArgs.push("--name-only");
        if (args?.nameStatus === true) diffArgs.push("--name-status");
        if (args?.contextLines !== undefined && Number.isFinite(Number(args.contextLines))) {
          const u = Math.max(0, Math.min(20, Math.floor(Number(args.contextLines))));
          diffArgs.push(`-U${u}`);
        }
        const refArg = typeof args?.ref === "string" && args.ref.trim()
          ? rejectFlagLike(args.ref, "ref")
          : typeof args?.base === "string" && args.base.trim()
            ? rejectFlagLike(args.base, "base")
            : typeof args?.range === "string" && args.range.trim()
              ? rejectFlagLike(args.range, "range")
              : undefined;
        if (refArg) diffArgs.push(refArg);
        const rawPaths = Array.isArray(args?.paths)
          ? args.paths.filter((p: unknown): p is string => typeof p === "string" && p.trim().length > 0).map((p: string) => p.trim())
          : typeof args?.path === "string" && args.path.trim()
            ? [args.path.trim()]
            : [];
        if (rawPaths.length > 0) diffArgs.push("--", ...rawPaths);
        const capBytes = Number.isFinite(Number(args?.maxBytes))
          ? Math.max(1024, Math.min(256 * 1024, Math.floor(Number(args.maxBytes))))
          : GIT_SHOW_PATCH_MAX_BYTES;
        const res = await runGitPlumbing(cwd, diffArgs, signal, capBytes + 2048);
        if (!res.ok) return { ok: false, error: res.stderr.trim() || "git diff failed" };
        const buf = Buffer.from(res.stdout, "utf8");
        const truncated = buf.length > capBytes;
        const diff = truncated
          ? `${sliceUtf8Head(res.stdout, capBytes)}\n…[git.diff output capped at ${Math.round(capBytes / 1024)} KB]`
          : res.stdout;
        return { diff, output: diff, truncated, bytes: buf.length };
      }

      if (action === "log") {
        const rawLimit = Number(args?.limit ?? args?.maxCount ?? args?.n ?? 10);
        const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(50, Math.floor(rawLimit))) : 10;
        const pathArg = typeof args?.path === "string" && args.path.trim() ? args.path.trim() : undefined;
        const grepArg = typeof args?.grep === "string" && args.grep.trim() ? args.grep.trim() : undefined;
        const rangeArg = typeof args?.range === "string" && args.range.trim() ? rejectFlagLike(args.range, "range") : undefined;
        const explicitAllFiles = args?.files === true;
        const includeFiles = args?.oneline === true
          ? (explicitAllFiles || args?.stat === true)
          : (args?.files !== false);
        const logArgs = [
          "log",
          "-n", String(limit),
          ...(includeFiles ? ["--name-only"] : []),
          includeFiles
            ? "--pretty=format:%x1e%H%x1f%h%x1f%aI%x1f%an%x1f%s%x1f"
            : "--pretty=format:%x1e%H%x1f%h%x1f%aI%x1f%an%x1f%s",
        ];
        if (grepArg) logArgs.push(`--grep=${grepArg}`);
        if (rangeArg) logArgs.push(rangeArg);
        if (pathArg) logArgs.push("--", pathArg);
        const res = await runGitPlumbing(cwd, logArgs, signal);
        if (!res.ok) return { ok: false, error: res.stderr.trim() || "git log failed" };
        const GIT_LOG_FILES_CAP = 20;
        const commits: Array<{
          sha: string; shortSha: string; date: string; author: string; subject: string;
          files?: string[]; filesTotal?: number; filesTruncated?: boolean;
        }> = [];
        for (const chunk of res.stdout.split("\x1e")) {
          if (!chunk.trim()) continue;
          const parts = chunk.split("\x1f");
          if (parts.length < 5) continue;
          const [sha, shortSha, date, author, subject, filesRaw = ""] = parts;
          if (includeFiles) {
            const allFiles = filesRaw.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
            if (!explicitAllFiles && allFiles.length > GIT_LOG_FILES_CAP) {
              commits.push({
                sha: sha!,
                shortSha: shortSha!,
                date: date!,
                author: author!,
                subject: subject!,
                files: allFiles.slice(0, GIT_LOG_FILES_CAP),
                filesTotal: allFiles.length,
                filesTruncated: true,
              });
            } else {
              commits.push({ sha: sha!, shortSha: shortSha!, date: date!, author: author!, subject: subject!, files: allFiles });
            }
          } else {
            commits.push({ sha: sha!, shortSha: shortSha!, date: date!, author: author!, subject: subject!.trim() });
          }
        }
        return { commits };
      }

      if (action === "show") {
        const rev = rejectFlagLike(String(args?.rev ?? "HEAD"), "rev");
        if (!rev) return { ok: false, error: "git.show requires a non-empty rev" };
        const pathArg = typeof args?.path === "string" && args.path.trim() ? args.path.trim() : undefined;
        const includePatch = args?.patch === true;
        const pathTail = pathArg ? ["--", pathArg] : [];
        const [metaNumstat, nameStatus, patchRes] = await Promise.all([
          runGitPlumbing(cwd, ["show", "--no-color", "--format=%H%x1f%an%x1f%aI%x1f%B%x1e", "--numstat", rev, ...pathTail], signal),
          runGitPlumbing(cwd, ["show", "--no-color", "--format=", "--name-status", rev, ...pathTail], signal),
          includePatch ? runGitPlumbing(cwd, ["show", "--no-color", "--format=", "--patch", rev, ...pathTail], signal, GIT_SHOW_PATCH_MAX_BYTES + 2048) : Promise.resolve(undefined),
        ]);
        if (!metaNumstat.ok) return { ok: false, error: metaNumstat.stderr.trim() || `git show ${rev} failed` };
        const rsIdx = metaNumstat.stdout.indexOf("\x1e");
        const headerPart = rsIdx >= 0 ? metaNumstat.stdout.slice(0, rsIdx) : metaNumstat.stdout;
        const numstatPart = rsIdx >= 0 ? metaNumstat.stdout.slice(rsIdx + 1) : "";
        const [sha = "", author = "", date = "", message = ""] = headerPart.split("\x1f");
        const statusByPath = new Map<string, string>();
        if (nameStatus.ok) {
          for (const line of nameStatus.stdout.split(/\r?\n/)) {
            if (!line.trim()) continue;
            const cols = line.split("\t");
            if (cols.length >= 2) {
              const st = cols[0]!.trim();
              const p = cols.length >= 3 && /^[RC]/.test(st) ? cols[2]! : cols[1]!;
              statusByPath.set(p, st);
            }
          }
        }
        const files: Array<{ status: string; path: string; added: number; deleted: number }> = [];
        const seenPaths = new Set<string>();
        for (const line of numstatPart.split(/\r?\n/)) {
          if (!line.trim()) continue;
          const cols = line.split("\t");
          if (cols.length < 3) continue;
          const added = cols[0] === "-" ? 0 : Number(cols[0]) || 0;
          const deleted = cols[1] === "-" ? 0 : Number(cols[1]) || 0;
          const p = cols.slice(2).join("\t");
          seenPaths.add(p);
          files.push({ status: statusByPath.get(p) ?? "M", path: p, added, deleted });
        }
        for (const [p, st] of statusByPath.entries()) {
          if (!seenPaths.has(p)) files.push({ status: st, path: p, added: 0, deleted: 0 });
        }
        let patch: string | undefined;
        if (includePatch && patchRes?.ok) {
          const buf = Buffer.from(patchRes.stdout, "utf8");
          patch = buf.length > GIT_SHOW_PATCH_MAX_BYTES
            ? `${sliceUtf8Head(patchRes.stdout, GIT_SHOW_PATCH_MAX_BYTES)}\n…[git.show patch capped at 32 KB]`
            : patchRes.stdout;
        }
        return {
          sha: sha.trim(),
          author: author.trim(),
          date: date.trim(),
          message: message.trim(),
          files,
          ...(patch !== undefined ? { patch } : {}),
        };
      }

      if (action === "blame") {
        const pathArg = rejectFlagLike(String(args?.path ?? ""), "path");
        if (!pathArg) return { ok: false, error: "git.blame requires a non-empty path" };
        const blameArgs = ["blame", "--porcelain"];
        const hasStart = args?.startLine !== undefined && args?.startLine !== null;
        const hasEnd = args?.endLine !== undefined && args?.endLine !== null;
        if (hasStart) {
          const start = Math.max(1, Math.floor(Number(args.startLine) || 1));
          const end = hasEnd ? Math.max(start, Math.floor(Number(args.endLine) || start)) : start;
          blameArgs.push("-L", `${start},${end}`);
        }
        blameArgs.push("--", pathArg);
        const res = await runGitPlumbing(cwd, blameArgs, signal);
        if (!res.ok) return { ok: false, error: res.stderr.trim() || `git blame ${pathArg} failed` };
        const commitMeta = new Map<string, { author: string; date: string; summary: string }>();
        const rawLines: Array<{ line: number; sha: string; author: string; date: string; summary: string }> = [];
        const rows = res.stdout.split(/\r?\n/);
        let curSha = "";
        let curLine = 0;
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i]!;
          const hdr = /^([0-9a-f]{40})\s+\d+\s+(\d+)(?:\s+\d+)?$/.exec(row);
          if (hdr) {
            curSha = hdr[1]!;
            curLine = Number(hdr[2]);
            if (!commitMeta.has(curSha)) commitMeta.set(curSha, { author: "", date: "", summary: "" });
            continue;
          }
          if (!curSha) continue;
          const meta = commitMeta.get(curSha)!;
          if (row.startsWith("author ")) meta.author = row.slice(7).trim();
          else if (row.startsWith("author-time ")) {
            const sec = Number(row.slice(12).trim());
            if (Number.isFinite(sec)) meta.date = new Date(sec * 1000).toISOString();
          } else if (row.startsWith("summary ")) meta.summary = row.slice(8).trim();
          else if (row.startsWith("\t")) {
            rawLines.push({ line: curLine, sha: curSha, author: meta.author, date: meta.date, summary: meta.summary });
          }
        }
        const grouped: Array<{ startLine: number; endLine: number; sha: string; author: string; date: string; summary: string }> = [];
        for (const item of rawLines) {
          const prev = grouped.at(-1);
          if (prev && prev.sha === item.sha && item.line === prev.endLine + 1) {
            prev.endLine = item.line;
          } else {
            grouped.push({ startLine: item.line, endLine: item.line, sha: item.sha, author: item.author, date: item.date, summary: item.summary });
          }
        }
        return { lines: grouped };
      }
      if (action === "mergebase") {
        const refA = rejectFlagLike(String(args?.a ?? "HEAD"), "a") || "HEAD";
        const explicitB = typeof args?.b === "string" && args.b.trim() ? rejectFlagLike(args.b, "b") : undefined;
        const candidates = explicitB ? [explicitB] : ["main", "origin/main", "develop", "origin/develop", "master", "origin/master"];
        let lastErr = "";
        for (const baseRef of candidates) {
          const res = await runGitPlumbing(cwd, ["merge-base", refA, baseRef], signal);
          if (res.ok && res.stdout.trim()) {
            return { sha: res.stdout.trim(), baseRef };
          }
          lastErr = res.stderr.trim() || lastErr;
        }
        return { ok: false, error: lastErr || `git merge-base failed for ${refA} against ${candidates.join(", ")}` };
      }

      if (action === "rangediff") {
        const refA = rejectFlagLike(String(args?.a ?? ""), "a");
        const refB = rejectFlagLike(String(args?.b ?? ""), "b");
        const refC = typeof args?.c === "string" && args.c.trim() ? rejectFlagLike(args.c, "c") : undefined;
        if (!refA || !refB) return { ok: false, error: "git.rangeDiff requires non-empty a and b arguments" };
        const rdArgs = ["range-diff", "--no-color", refA, refB, ...(refC ? [refC] : [])];
        const res = await runGitPlumbing(cwd, rdArgs, signal, GIT_SHOW_PATCH_MAX_BYTES + 2048);
        if (!res.ok) return { ok: false, error: res.stderr.trim() || "git range-diff failed" };
        const buf = Buffer.from(res.stdout, "utf8");
        const truncated = buf.length > GIT_SHOW_PATCH_MAX_BYTES;
        const output = truncated
          ? `${sliceUtf8Head(res.stdout, GIT_SHOW_PATCH_MAX_BYTES)}\n…[git.rangeDiff output capped at 32 KB]`
          : res.stdout;
        return { output, truncated };
      }

      if (action === "stack") {
        const [branchRes, headRes, upstreamRes, refsRes] = await Promise.all([
          runGitPlumbing(cwd, ["rev-parse", "--abbrev-ref", "HEAD"], signal),
          runGitPlumbing(cwd, ["rev-parse", "--short", "HEAD"], signal),
          runGitPlumbing(cwd, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], signal),
          runGitPlumbing(cwd, ["for-each-ref", "--sort=-committerdate", "--count=15", "--format=%(refname:short)%1f%(objectname:short)%1f%(subject)", "refs/heads"], signal),
        ]);
        if (!branchRes.ok && !headRes.ok) {
          return { ok: false, error: branchRes.stderr.trim() || headRes.stderr.trim() || "git stack failed" };
        }
        const currentBranch = branchRes.ok && branchRes.stdout.trim() ? branchRes.stdout.trim() : "HEAD";
        const head = headRes.ok && headRes.stdout.trim() ? headRes.stdout.trim() : null;
        const upstream = upstreamRes.ok && upstreamRes.stdout.trim() ? upstreamRes.stdout.trim() : null;
        let ahead = 0;
        let behind = 0;
        if (upstream) {
          const countsRes = await runGitPlumbing(cwd, ["rev-list", "--left-right", "--count", "HEAD...@{u}"], signal);
          if (countsRes.ok) {
            const parts = countsRes.stdout.trim().split(/\s+/);
            ahead = Number(parts[0]) || 0;
            behind = Number(parts[1]) || 0;
          }
        }
        const recentBranches: Array<{ name: string; sha: string; subject: string }> = [];
        if (refsRes.ok) {
          for (const line of refsRes.stdout.split(/\r?\n/)) {
            if (!line.trim()) continue;
            const [name = "", sha = "", subject = ""] = line.split("\x1f");
            if (name) recentBranches.push({ name, sha, subject });
          }
        }
        return { currentBranch, head, upstream, ahead, behind, recentBranches };
      }

      return { ok: false, error: `Unsupported git_query action '${action}' (read-only allowlist: status, diff, log, show, blame, mergeBase, rangeDiff, stack)` };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // Strictly read-only typed gh.* plumbing for codemode (8s timeout, argv array, zero shell interpolation, zero mutations).
  const GH_QUERY_TIMEOUT_MS = 8_000;
  const runGhPlumbing = (
    cwd: string,
    ghArgs: string[],
    signal?: AbortSignal,
    maxBuffer = 1024 * 1024,
  ): Promise<{ ok: boolean; exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }> =>
    new Promise((resolvePromise) => {
      let settled = false;
      let timedOut = false;
      let stdout = "";
      let stderr = "";
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn("gh", ghArgs, {
          cwd,
          detached: process.platform !== "win32",
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        resolvePromise({ ok: false, exitCode: null, stdout: "", stderr: err instanceof Error ? err.message : String(err), timedOut: false });
        return;
      }
      const killTree = () => {
        try {
          if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {}
      };
      child.stdout?.on("data", (chunk: Buffer | string) => {
        if (stdout.length >= maxBuffer) return;
        const s = typeof chunk === "string" ? chunk : chunk.toString("utf8");
        stdout += stdout.length + s.length > maxBuffer ? s.slice(0, maxBuffer - stdout.length) : s;
      });
      child.stderr?.on("data", (chunk: Buffer | string) => {
        if (stderr.length >= 64 * 1024) return;
        stderr += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      });
      const finish = (code: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolvePromise({ ok: !timedOut && code === 0, exitCode: code, stdout, stderr, timedOut });
      };
      const onAbort = () => { timedOut = true; killTree(); finish(null); };
      if (signal?.aborted) { onAbort(); return; }
      signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => {
        timedOut = true;
        stderr = stderr || `gh command timed out after ${GH_QUERY_TIMEOUT_MS}ms`;
        killTree();
        finish(null);
      }, GH_QUERY_TIMEOUT_MS);
      timer.unref?.();
      child.once("error", (err) => { stderr = err.message; finish(null); });
      child.once("close", (code) => finish(code));
    });

  const validatePrRef = (raw: unknown): string | undefined => {
    if (raw === undefined || raw === null || raw === "") return undefined;
    if (typeof raw === "number") {
      if (!Number.isSafeInteger(raw) || raw <= 0) throw new Error(`gh PR number must be a positive integer, got ${raw}`);
      return String(raw);
    }
    const trimmed = String(raw).trim();
    if (!trimmed) return undefined;
    if (trimmed.startsWith("-")) throw new Error("gh PR ref must not start with '-'");
    if (/[\s\x00-\x1f]/.test(trimmed)) throw new Error("gh PR ref must not contain whitespace or control characters");
    return trimmed;
  };

  bridge.set("gh_query", async (args, ctx, signal) => {
    const action = typeof args?.action === "string" ? args.action.trim().toLowerCase() : "";
    const cwd = ctx?.cwd ? resolve(String(ctx.cwd)) : process.cwd();
    try {
      if (action === "pr") {
        const prRef = validatePrRef(args?.num);
        const fields = "number,title,state,isDraft,baseRefName,headRefName,url,mergeable,additions,deletions,changedFiles";
        const res = await runGhPlumbing(cwd, ["pr", "view", ...(prRef ? [prRef] : []), "--json", fields], signal);
        if (!res.ok) return { ok: false, error: res.stderr.trim() || "gh pr view failed" };
        const parsed = JSON.parse(res.stdout);
        return {
          number: parsed.number,
          title: parsed.title,
          state: parsed.state,
          isDraft: Boolean(parsed.isDraft),
          baseRefName: parsed.baseRefName,
          headRefName: parsed.headRefName,
          url: parsed.url,
          mergeable: parsed.mergeable,
          additions: Number(parsed.additions) || 0,
          deletions: Number(parsed.deletions) || 0,
          changedFiles: Number(parsed.changedFiles) || 0,
        };
      }

      if (action === "checks") {
        const prRef = validatePrRef(args?.num);
        const res = await runGhPlumbing(cwd, ["pr", "checks", ...(prRef ? [prRef] : []), "--json", "name,state,bucket,link,workflow"], signal);
        let parsed: any;
        try {
          parsed = res.stdout.trim() ? JSON.parse(res.stdout) : undefined;
        } catch {
          parsed = undefined;
        }
        if (!Array.isArray(parsed)) {
          return { ok: false, error: res.stderr.trim() || "gh pr checks failed" };
        }
        const failing: any[] = [];
        const pending: any[] = [];
        let passingCount = 0;
        for (const item of parsed) {
          const bucket = String(item?.bucket ?? "").toLowerCase();
          const state = String(item?.state ?? "").toLowerCase();
          const entry = {
            name: String(item?.name ?? ""),
            state: String(item?.state ?? ""),
            ...(item?.workflow ? { workflow: String(item.workflow) } : {}),
            ...(item?.link ? { link: String(item.link) } : {}),
          };
          if (bucket === "fail" || bucket === "cancel" || /fail|error|timed_out|action_required|cancelled|startup_failure/.test(state)) {
            failing.push(entry);
          } else if (bucket === "pending" || /pending|queued|in_progress|waiting|requested|expected/.test(state)) {
            pending.push(entry);
          } else {
            passingCount++;
          }
        }
        return {
          allPassed: failing.length === 0 && pending.length === 0,
          failing,
          pending,
          passingCount,
        };
      }

      if (action === "reviewthreads") {
        const prRef = validatePrRef(args?.num);
        const unresolvedOnly = args?.unresolvedOnly !== false;
        const prMetaRes = await runGhPlumbing(cwd, ["pr", "view", ...(prRef ? [prRef] : []), "--json", "number,url"], signal);
        if (!prMetaRes.ok) return { ok: false, error: prMetaRes.stderr.trim() || "gh pr view failed" };
        const prMeta = JSON.parse(prMetaRes.stdout);
        const prNumber = Number(prMeta?.number);
        if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
          return { ok: false, error: "Could not resolve PR number from gh pr view" };
        }
        let owner = "";
        let repo = "";
        const urlMatch = /^https?:\/\/[^/]+\/([^/]+)\/([^/]+)\/pull\/\d+/.exec(String(prMeta?.url ?? ""));
        if (urlMatch) {
          owner = urlMatch[1]!;
          repo = urlMatch[2]!;
        } else {
          const repoRes = await runGhPlumbing(cwd, ["repo", "view", "--json", "nameWithOwner"], signal);
          if (repoRes.ok) {
            const nwo = String(JSON.parse(repoRes.stdout)?.nameWithOwner ?? "");
            const parts = nwo.split("/");
            if (parts.length === 2) { owner = parts[0]!; repo = parts[1]!; }
          }
        }
        if (!owner || !repo) return { ok: false, error: "Could not resolve owner/repo for gh.reviewThreads" };
        const gqlQuery = "query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){reviewThreads(first:100){nodes{isResolved isOutdated path line originalLine comments(first:20){nodes{author{login} body}}}}}}}";
        const gqlRes = await runGhPlumbing(
          cwd,
          ["api", "graphql", "-F", `owner=${owner}`, "-F", `repo=${repo}`, "-F", `number=${prNumber}`, "-f", `query=${gqlQuery}`],
          signal,
        );
        if (!gqlRes.ok) return { ok: false, error: gqlRes.stderr.trim() || "gh api graphql reviewThreads failed" };
        const data = JSON.parse(gqlRes.stdout);
        const rawNodes = data?.data?.repository?.pullRequest?.reviewThreads?.nodes;
        const nodes = Array.isArray(rawNodes) ? rawNodes : [];
        const threads = nodes
          .filter((n: any) => !unresolvedOnly || !n?.isResolved)
          .map((n: any) => ({
            path: n?.path ?? null,
            line: n?.line ?? n?.originalLine ?? null,
            isOutdated: Boolean(n?.isOutdated),
            comments: (Array.isArray(n?.comments?.nodes) ? n.comments.nodes : []).map((c: any) => ({
              author: String(c?.author?.login ?? "unknown"),
              body: String(c?.body ?? ""),
            })),
          }));
        return { threads };
      }

      return { ok: false, error: `Unsupported gh_query action '${action}' (read-only allowlist: pr, checks, reviewThreads)` };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // Wave C2: Resilient s1.* local BM25/token-overlap fallback
  bridge.set("s1.localFallback", async (args) => handleS1LocalFallbackOp(args ?? {}));

  // Wave C2: <20ms probe() + Saved Continuous Probes (cm-probes.json)
  bridge.set("probe.eval", async (args, ctx) => {
    try {
      if (Array.isArray(args?.rest)) {
        const { inputs, opts } = normalizeProbeCallArgs(args.rest);
        return await evaluateProbe(String(args?.spec ?? ""), inputs as any, {
          ...opts,
          cwd: (opts.cwd as string | undefined) ?? args?.cwd ?? ctx?.cwd,
        });
      }
      return await evaluateProbe(String(args?.spec ?? ""), args?.inputs, {
        cwd: args?.cwd ?? ctx?.cwd,
        spread: args?.spread,
        singleInvocation: args?.singleInvocation,
      });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  bridge.set("probe.save", async (args, ctx) => {
    try {
      return saveContinuousProbe(kvFor(ctx).dir, String(args?.name ?? ""), args?.source, {
        cwd: args?.cwd ?? ctx?.cwd,
        timeoutMs: args?.timeoutMs,
      });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  bridge.set("probe.list", async (_args, ctx) => ({
    ok: true,
    probes: loadSavedProbes(kvFor(ctx).dir),
  }));
  bridge.set("probe.remove", async (args, ctx) => {
    try {
      return removeContinuousProbe(kvFor(ctx).dir, String(args?.name ?? ""));
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  bridge.set("probe.runSaved", async (args, ctx) => {
    try {
      return await runSavedProbes(kvFor(ctx).dir, {
        cwd: args?.cwd ?? ctx?.cwd,
        timeoutMs: args?.timeoutMs,
      });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  // Wave D3/N1: Differential semantic equivalence partitioning & ddmin counterexample shrinking
  bridge.set("probe.diff", async (args, ctx) => {
    try {
      const target = String(args?.target ?? args?.spec ?? args?.arg0 ?? "");
      const restricted = isRestricted(ctx);
      const safeCwd = resolveContainedSubCwd(args?.cwd, ctx?.cwd, { restricted, ctx });
      return await runDiffSemantics(target, { ...(args ?? {}), cwd: safeCwd, restricted });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  bridge.set("verify.diffSemantics", async (args, ctx) => {
    try {
      const pathOrTarget = typeof args?.target === "string" ? args.target : (typeof args?.path === "string" ? args.path : (typeof args?.arg0 === "string" ? args.arg0 : undefined));
      const restricted = isRestricted(ctx);
      const safeCwd = resolveContainedSubCwd(args?.cwd, ctx?.cwd, { restricted, ctx });
      return await verifyDiffSemantics(pathOrTarget, { ...(args ?? {}), cwd: safeCwd, restricted });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  // Wave D3/S2: One-shot causal intervention X-ray (capture + do() at file:line)
  bridge.set("probe.xray", async (args, ctx, signal) => {
    try {
      const restricted = isRestricted(ctx);
      const safeCwd = resolveContainedSubCwd(args?.cwd, ctx?.cwd, { restricted, ctx });
      return await runProbeXray({ ...(args ?? {}), cwd: safeCwd, restricted }, signal);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  // Flying-Car Zone 1: Interrogative causal whyline (whyDidnt / whyDid / compare / xray)
  bridge.set("probe.why", async (args, ctx, signal) => {
    try {
      const restricted = isRestricted(ctx);
      const safeCwd = resolveContainedSubCwd(args?.cwd, ctx?.cwd, { restricted, ctx });
      const input = args && typeof args === "object" && !Array.isArray(args) ? { ...args, cwd: safeCwd } : { cmd: String(args ?? ""), cwd: safeCwd };
      return await runProbeWhy(input, { cwd: safeCwd, signal, restricted });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  // Flying-Car Zone 2: Direct 3-Plane Chronos schedule bridge op
  bridge.set("probe.schedule", async (args, ctx) => {
    try {
      const restricted = isRestricted(ctx);
      const safeCwd = resolveContainedSubCwd(args?.cwd, ctx?.cwd, { restricted, ctx });
      const rawObj = args && typeof args === "object" && !Array.isArray(args) ? args : {};
      return await runChronosSchedule({
        ...(typeof rawObj.cmd === "string" ? { cmd: rawObj.cmd } : {}),
        ...(typeof rawObj.fn === "string" ? { fn: rawObj.fn } : {}),
        ...(typeof rawObj.testCode === "string" ? { testCode: rawObj.testCode } : {}),
        ...(typeof rawObj.testNear === "string" ? { testNear: rawObj.testNear } : {}),
        cwd: safeCwd,
        ...parseScheduleArg(rawObj.schedule ?? rawObj, rawObj),
      });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  // Wave E2 + Zone 5 + Piece 1A: Stateful probe.test({ id, near, baseDiff, promoteTo? }) -> probe.edit -> probe.promote
  bridge.set("probe.test", async (args, ctx, signal) => {
    try {
      const probeId = normalizeProbeDraftId(args?.id);
      const restricted = isRestricted(ctx);
      const safeCwd = resolveContainedSubCwd(args?.cwd, ctx?.cwd, { restricted, ctx });
      const code = String(args?.code ?? "");
      const hasExistingPath = typeof args?.path === "string" && args.path.trim().length > 0;
      if (code.trim() || !hasExistingPath) {
        saveProbeDraft(kvFor(ctx), storeFor(ctx), {
          id: probeId,
          code,
          near: typeof args?.near === "string" ? args.near : undefined,
          baseDiff: typeof args?.baseDiff === "boolean" ? args.baseDiff : undefined,
          runner: typeof args?.runner === "string" ? (args.runner as any) : undefined,
          cwd: safeCwd,
        });
      }
      const res = await executeProbeTestEnhanced(bridge, args, ctx, signal, undefined, restricted);
      const graduateHint = formatProbeGraduateHint(probeId);
      const out: any = res && typeof res === "object"
        ? { ...res, probeId, ...(hasExistingPath ? {} : { graduateHint }) }
        : { ok: Boolean(res), probeId, ...(hasExistingPath ? {} : { graduateHint }) };
      if (typeof args?.promoteTo === "string" && args.promoteTo.trim() && out.ok === true) {
        const promoted = await promoteProbeDraft(kvFor(ctx), storeFor(ctx), probeId, args.promoteTo.trim(), {
          overwrite: args?.overwrite === true,
          append: args?.append === true,
          cwd: safeCwd,
          ctx,
          signal,
          restricted,
        });
        out.promoted = promoted;
      }
      if (out.ok === true && !out.promoted && !hasExistingPath) {
        const promoteReminder = `-> probe.promote(${JSON.stringify(probeId)}, "<dest>")`;
        if (typeof out.text === "string" && out.text.trim()) {
          if (!out.text.includes("probe.promote(")) out.text = `${out.text}\n${promoteReminder}`;
        } else {
          out.text = [typeof out.output === "string" ? out.output.trim() : "", promoteReminder].filter(Boolean).join("\n");
        }
      }
      return out;
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  bridge.set("probe.edit", async (args, ctx, signal) => {
    try {
      const updated = editProbeDraft(kvFor(ctx), storeFor(ctx), args?.id, args?.patch);
      const runOpts = args?.runOpts;
      const shouldRun = runOpts === true
        || (runOpts && typeof runOpts === "object" && (
          runOpts.run === true
          || runOpts.near !== undefined
          || runOpts.baseDiff !== undefined
          || runOpts.runner !== undefined
          || runOpts.schedule !== undefined
        ));
      if (shouldRun) {
        const ro = runOpts && typeof runOpts === "object" ? runOpts : {};
        const testArgs = {
          id: updated.id,
          code: updated.code,
          near: ro.near ?? updated.near,
          baseDiff: ro.baseDiff ?? updated.baseDiff,
          runner: ro.runner ?? updated.runner,
          timeoutMs: ro.timeoutMs,
          schedule: ro.schedule,
          cwd: ro.cwd ?? updated.cwd,
        };
        const testRes = await executeProbeTestEnhanced(bridge, testArgs, ctx, signal);
        const editOut: any = {
          ...(testRes && typeof testRes === "object" ? testRes : { ok: Boolean(testRes) }),
          edited: true,
          probeId: updated.id,
          graduateHint: formatProbeGraduateHint(updated.id),
          lines: updated.code.split(/\r?\n/).length,
          bytes: Buffer.byteLength(updated.code, "utf8"),
        };
        if (editOut.ok === true && !editOut.promoted) {
          const promoteReminder = `-> probe.promote(${JSON.stringify(updated.id)}, "<dest>")`;
          if (typeof editOut.text === "string" && editOut.text.trim()) {
            if (!editOut.text.includes("probe.promote(")) editOut.text = `${editOut.text}\n${promoteReminder}`;
          } else {
            editOut.text = [typeof editOut.output === "string" ? editOut.output.trim() : "", promoteReminder].filter(Boolean).join("\n");
          }
        }
        return editOut;
      }
      return {
        ok: true,
        edited: true,
        probeId: updated.id,
        graduateHint: formatProbeGraduateHint(updated.id),
        lines: updated.code.split(/\r?\n/).length,
        bytes: Buffer.byteLength(updated.code, "utf8"),
        text: `-> probe.promote(${JSON.stringify(updated.id)}, "<dest>")`,
      };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  bridge.set("probe.promote", async (args, ctx, signal) => {
    try {
      const restricted = isRestricted(ctx);
      const safeCwd = resolveContainedSubCwd(args?.cwd, ctx?.cwd, { restricted, ctx });
      const rawDest = typeof args?.destPath === "string" ? args.destPath.trim() : "";
      const rawId = args?.id;
      const effectiveId = rawDest ? rawId : "last";
      const effectiveDest = rawDest || (typeof rawId === "string" ? rawId.trim() : "");
      return await promoteProbeDraft(kvFor(ctx), storeFor(ctx), effectiveId, effectiveDest, {
        overwrite: args?.overwrite === true,
        append: args?.append === true,
        cwd: safeCwd,
        ctx,
        signal,
        restricted,
      });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  if (!bridge.has("verify.test")) {
    bridge.set("verify.test", createVerifyTestWrapper());
  }
  bridge.set("world.forkPreview", async (args, ctx, signal) => {
    try {
      return await executeWorldForkPreview(args, ctx, signal, kvFor(ctx), undefined, isRestricted(ctx));
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  bridge.set("world.discriminate", async (args, ctx, signal) => {
    try {
      return await executeWorldDiscriminate(args, ctx, signal, undefined, isRestricted(ctx));
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  // Wave G2: 2-way off-diagonal state grid probe.matrix(target, factors, opts?)
  bridge.set("probe.matrix", async (args, ctx, signal) => {
    try {
      const restricted = isRestricted(ctx);
      const safeCwd = resolveContainedSubCwd(args?.cwd, ctx?.cwd, { restricted, ctx });
      return await runProbeMatrix(args?.target ?? "", args?.factors ?? {}, {
        mapArgs: args?.mapArgs,
        baseDiff: typeof args?.baseDiff === "boolean" ? args.baseDiff : undefined,
        baseRef: typeof args?.baseRef === "string" ? args.baseRef : undefined,
        beforeSource: typeof args?.beforeSource === "string" ? args.beforeSource : undefined,
        check: args?.check,
        maxCells: typeof args?.maxCells === "number" ? args.maxCells : undefined,
        timeoutMs: typeof args?.timeoutMs === "number" ? args.timeoutMs : undefined,
        spread: typeof args?.spread === "boolean" ? args.spread : undefined,
        cwd: safeCwd,
        restricted,
      }, signal);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  bridge.set("probe.fuzz", async (args, ctx) => {
    try {
      const restricted = isRestricted(ctx);
      const safeCwd = resolveContainedSubCwd(args?.cwd, ctx?.cwd, { restricted, ctx });
      return await runProbeFuzz(args?.target ?? args?.fn, args?.arbitraries, { ...(args ?? {}), cwd: safeCwd }, { cwd: safeCwd });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  bridge.set("verify.perturb", async (args, ctx) => {
    try {
      const restricted = isRestricted(ctx);
      const safeCwd = resolveContainedSubCwd(args?.cwd, ctx?.cwd, { restricted, ctx });
      return await runVerifyPerturb({ ...(args ?? {}), cwd: safeCwd }, { cwd: safeCwd });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  bridge.set("verify.prosecute", async (args, ctx) => {
    try {
      const restricted = isRestricted(ctx);
      if (restricted) return { ok: false, error: "verify.prosecute is disabled in read-only context" };
      const safeCwd = resolveContainedSubCwd(args?.cwd, ctx?.cwd, { restricted, ctx });
      return await runVerifyProsecute({ ...(args ?? {}), cwd: safeCwd }, { cwd: safeCwd });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  bridge.set("trace.run", async (args, ctx) => {
    try {
      const restricted = isRestricted(ctx);
      const safeCwd = resolveContainedSubCwd(args?.cwd, ctx?.cwd, { restricted, ctx });
      const sessionId = resolveLabSessionId(ctx);
      return await runTrace({ ...(args ?? {}), run: String(args?.run ?? args?.cmd ?? ""), cwd: safeCwd, sessionId });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  bridge.set("trace.diff", async (args, ctx) => {
    try {
      const restricted = isRestricted(ctx);
      const safeCwd = resolveContainedSubCwd(args?.cwd, ctx?.cwd, { restricted, ctx });
      const sessionId = resolveLabSessionId(ctx);
      return await runTraceDiff(args?.base, args?.candidate, { ...(args ?? {}), cwd: safeCwd, sessionId });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // Wave C2: Stateful ego.* browser bridge (persists spaceId & pageLabel in cm-store.json)
  bridge.set("ego.available", async () => {
    const bin = detectEgoBrowserBin();
    return { ok: true, available: Boolean(bin), bin: bin ?? null };
  });
  bridge.set("ego.state", async (_args, ctx) => ({ ok: true, ...getEgoState(kvFor(ctx)) }));
  bridge.set("ego.reset", async (_args, ctx) => resetEgoState(kvFor(ctx)));
  bridge.set("ego.run", async (args, ctx, signal) =>
    runEgoBrowser(String(args?.code ?? ""), { ...(args ?? {}), cwd: ctx?.cwd }, kvFor(ctx), signal),
  );
  bridge.set("ego.tabGoto", async (args, ctx, signal) =>
    runEgoTabGoto(String(args?.tab ?? args?.page ?? "main"), String(args?.url ?? ""), { ...(args ?? {}), cwd: ctx?.cwd }, kvFor(ctx), signal),
  );
  bridge.set("ego.tabAudit", async (args, ctx, signal) =>
    runEgoTabAudit(String(args?.tab ?? args?.page ?? "main"), { ...(args ?? {}), cwd: ctx?.cwd }, kvFor(ctx), signal),
  );
  bridge.set("ego.tabEval", async (args, ctx, signal) =>
    runEgoTabEval(String(args?.tab ?? args?.page ?? "main"), String(args?.code ?? ""), { ...(args ?? {}), cwd: ctx?.cwd }, kvFor(ctx), signal),
  );
  bridge.set("ego.tabClickText", async (args, ctx, signal) =>
    runEgoTabClickText(String(args?.tab ?? args?.page ?? "main"), String(args?.text ?? ""), { ...(args ?? {}), cwd: ctx?.cwd }, kvFor(ctx), signal),
  );
  bridge.set("ego.tabFillReact", async (args, ctx, signal) =>
    runEgoTabFillReact(String(args?.tab ?? args?.page ?? "main"), String(args?.selector ?? ""), String(args?.value ?? ""), { ...(args ?? {}), cwd: ctx?.cwd }, kvFor(ctx), signal),
  );
  bridge.set("ego.xray", async (args, ctx, signal) =>
    runEgoXray({ ...(args ?? {}), cwd: ctx?.cwd }, kvFor(ctx), signal),
  );
  bridge.set("ego.captureStrip", async (args, ctx, signal) =>
    runEgoCaptureStrip({ ...(args ?? {}), cwd: ctx?.cwd }, kvFor(ctx), signal),
  );
  bridge.set("ego.visualDiff", async (args, ctx, signal) =>
    runEgoVisualDiff({ ...(args ?? {}), cwd: ctx?.cwd }, kvFor(ctx), signal),
  );
  bridge.set("ego.snapshot", async (args, ctx, signal) =>
    runEgoSnapshot({ ...(args ?? {}), cwd: ctx?.cwd }, kvFor(ctx), signal),
  );
  bridge.set("ego.act", async (args, ctx, signal) =>
    runEgoAct(String(args?.ref ?? ""), args?.action, { ...(args ?? {}), cwd: ctx?.cwd }, kvFor(ctx), signal),
  );
  bridge.set("ego.inspect", async (args, ctx, signal) =>
    runEgoInspect({ ...(args ?? {}), cwd: ctx?.cwd }, kvFor(ctx), signal),
  );
  bridge.set("ego.actSequence", async (args, ctx, signal) =>
    runEgoActSequence(Array.isArray(args?.steps) ? args.steps : [], { ...(args ?? {}), cwd: ctx?.cwd }, kvFor(ctx), signal),
  );
  bridge.set("ego.baselineLock", async (args, ctx, signal) =>
    runEgoBaselineLock({ ...(args ?? {}), cwd: ctx?.cwd }, undefined, kvFor(ctx), signal),
  );
  bridge.set("ego.lockBaseline", async (args, ctx, signal) =>
    runEgoLockBaseline({ ...(args ?? {}), cwd: ctx?.cwd }, undefined, kvFor(ctx), signal),
  );
  bridge.set("ego.compare", async (args, ctx, signal) =>
    runEgoCompare({ ...(args ?? {}), cwd: ctx?.cwd, restricted: isRestricted(ctx) }, kvFor(ctx), signal),
  );
  bridge.set("visual.compare", async (args, ctx, signal) =>
    runEgoCompare({ ...(args ?? {}), cwd: ctx?.cwd, restricted: isRestricted(ctx) }, kvFor(ctx), signal),
  );
  if (!bridge.has("intent.assumption")) {
    bridge.set("intent.assumption", async (args, ctx, signal) => {
      const rawObj = typeof args === "string"
        ? { text: args }
        : args && typeof args === "object" && !Array.isArray(args)
          ? args
          : {};
      const text = String(rawObj.text ?? rawObj.assumption ?? rawObj.rationale ?? rawObj.summary ?? "").trim();
      if (!text) return { ok: false, error: "intent.assumption requires non-empty text" };
      const files = Array.isArray(rawObj.files) ? rawObj.files.map(String) : [];
      const symbols = Array.isArray(rawObj.symbols) ? rawObj.symbols.map(String) : [];
      const store = kvFor(ctx);
      const prev = Array.isArray(store.get("__jeito_intent_assumptions__"))
        ? (store.get("__jeito_intent_assumptions__") as unknown[])
        : [];
      const entry = {
        id: `asm_${randomUUID().slice(0, 8)}`,
        text,
        files,
        symbols,
        recordedAt: new Date().toISOString(),
      };
      store.set("__jeito_intent_assumptions__", [...prev.slice(-99), entry]);
      const recordHandler = bridge.get("intent.record");
      let persisted: unknown;
      if (typeof recordHandler === "function") {
        try {
          persisted = await recordHandler(
            {
              ...rawObj,
              text: text.startsWith("[ASSUMPTION]") ? text : `[ASSUMPTION] ${text}`,
              files,
              symbols,
              sourceKind: "manual_record",
            },
            ctx,
            signal,
          );
        } catch {}
      }
      return { ok: true, assumption: entry, ...(persisted ? { persisted } : {}) };
    });
  }
  if (!bridge.has("intent.spine")) {
    bridge.set("intent.spine", async (_args, ctx) => extractSessionIntentSpine(ctx, 10, kvFor(ctx)));
  }
  if (!bridge.has("intent.current")) {
    bridge.set("intent.current", async (_args, ctx) => extractSessionIntentSpine(ctx, 10, kvFor(ctx)));
  }
  if (!bridge.has("intent.pin")) {
    bridge.set("intent.pin", async (args, ctx) => executeIntentPin(args, ctx, kvFor(ctx)));
  }
  if (!bridge.has("intent.tree")) {
    bridge.set("intent.tree", async (args, ctx) => executeIntentTree(args, ctx, kvFor(ctx)));
  }
  if (!bridge.has("intent.subgoal")) {
    bridge.set("intent.subgoal", async (args, ctx) => executeIntentSubgoal(args, ctx, kvFor(ctx)));
  }
  if (!bridge.has("intent.disagree")) {
    bridge.set("intent.disagree", async (args, ctx) => executeIntentDisagree(args, ctx, kvFor(ctx)));
  }
  if (!bridge.has("intent.bet")) {
    bridge.set("intent.bet", async (args, ctx) => executeIntentBet(args, ctx, kvFor(ctx)));
  }
  const resolveCouncilAttachHandle = (ctx: any) => (handle: string) => {
    if (handle === "intent:current" || handle === "intent:spine") {
      return extractSessionIntentSpine(ctx, 10, kvFor(ctx)).capsule;
    }
    const fsStore = getFrameStore(ctx);
    if (/^diff:/i.test(handle)) {
      const rev = handle.slice(5).trim() || "HEAD";
      try {
        return execFileSync("git", ["diff", rev], { cwd: ctx?.cwd ?? process.cwd(), encoding: "utf8", maxBuffer: 2 * 1024 * 1024 }).slice(0, 10_000);
      } catch {
        return undefined;
      }
    }
    return fsStore.resolveRawText(handle).text;
  };
  if (!bridge.has("intent.spar")) {
    bridge.set("intent.spar", async (args, ctx, signal) =>
      executeIntentSpar(args, ctx, kvFor(ctx), signal, resolveCouncilAttachHandle(ctx)),
    );
  }
  if (!bridge.has("intent.poke")) {
    bridge.set("intent.poke", async (args, ctx, signal) => executeIntentPoke(args, ctx, kvFor(ctx), signal));
  }
  if (!bridge.has("intent.collide")) {
    bridge.set("intent.collide", async (args, ctx, signal) => executeIntentPoke(args, ctx, kvFor(ctx), signal));
  }
  if (!bridge.has("intent.talk")) {
    bridge.set("intent.talk", async (args, ctx, signal) => executeCouncilTalk(args, ctx, kvFor(ctx), signal));
  }
  if (!bridge.has("intent.reaudit")) {
    bridge.set("intent.reaudit", async (args, ctx, signal) =>
      executeCouncilReaudit(args, ctx, kvFor(ctx), signal, resolveCouncilAttachHandle(ctx)),
    );
  }
  if (!bridge.has("team.roster")) {
    bridge.set("team.roster", async (args, ctx) => executeTeamRoster(args, kvFor(ctx)));
  }
  if (!bridge.has("team.markFailure")) {
    bridge.set("team.markFailure", async (args, ctx) => executeTeamMarkFailure(args, kvFor(ctx)));
  }
  if (!bridge.has("team.evict")) {
    bridge.set("team.evict", async (args, ctx) => executeTeamEvict(args, kvFor(ctx)));
  }
  if (!bridge.has("team.prepareAssignment")) {
    bridge.set("team.prepareAssignment", async (args, ctx) => executeTeamPrepareAssignment(args, ctx, kvFor(ctx)));
  }
  // Wave C2: Native sessions.* transcript API (restricted strictly to host sessions root; caller rootDir forbidden)
  const rejectCallerSessionsRootDir = (args: any): { ok: false; error: string } | undefined => {
    if (
      args && typeof args === "object"
      && (("rootDir" in args && args.rootDir !== undefined) || ("sessionsDir" in args && args.sessionsDir !== undefined))
    ) {
      return { ok: false, error: "Caller-supplied rootDir is disallowed for sessions.*; sessions are restricted to the host sessions root" };
    }
    return undefined;
  };
  bridge.set("sessions.list", async (args) => {
    const denied = rejectCallerSessionsRootDir(args);
    if (denied) return denied;
    try { return listSessions({ limit: args?.limit, cwd: args?.cwd, since: args?.since, query: args?.query }); }
    catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
  });
  bridge.set("sessions.digest", async (args, ctx) => {
    const denied = rejectCallerSessionsRootDir(args);
    if (denied) return denied;
    try { return digestSession(String(args?.target ?? args?.path ?? args?.id ?? ""), { cwd: typeof args?.cwd === "string" && args.cwd.trim() ? args.cwd : ctx?.cwd }); }
    catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
  });
  bridge.set("sessions.errors", async (args, ctx) => {
    const denied = rejectCallerSessionsRootDir(args);
    if (denied) return denied;
    try { return extractSessionErrors(String(args?.target ?? args?.path ?? args?.id ?? ""), { limit: args?.limit, tool: args?.tool, cwd: typeof args?.cwd === "string" && args.cwd.trim() ? args.cwd : ctx?.cwd }); }
    catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
  });
  bridge.set("sessions.turns", async (args, ctx) => {
    const denied = rejectCallerSessionsRootDir(args);
    if (denied) return denied;
    try {
      return readSessionTurns(String(args?.target ?? args?.path ?? args?.id ?? ""), {
        from: args?.from,
        to: args?.to,
        limit: args?.limit,
        role: args?.role,
        includeSystem: args?.includeSystem,
        includeThinking: args?.includeThinking === true,
        maxChars: args?.maxChars,
        cwd: typeof args?.cwd === "string" && args.cwd.trim() ? args.cwd : ctx?.cwd,
      });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  bridge.set("sessions.live", async (args, ctx) => {
    const denied = rejectCallerSessionsRootDir(args);
    if (denied) return denied;
    try {
      return liveSessions({
        cwd: typeof args?.cwd === "string" && args.cwd.trim() ? args.cwd : ctx?.cwd,
        windowMinutes: args?.windowMinutes,
        limit: args?.limit,
        allWorkspaces: args?.allWorkspaces === true,
        stuckThresholdMs: args?.stuckThresholdMs,
      });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  bridge.set("sessions.peek", async (args, ctx) => {
    const denied = rejectCallerSessionsRootDir(args);
    if (denied) return denied;
    try {
      return peekSession(String(args?.target ?? args?.path ?? args?.id ?? args?.name ?? ""), {
        cwd: typeof args?.cwd === "string" && args.cwd.trim() ? args.cwd : ctx?.cwd,
      });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  bridge.set("sessions.xray", async (args, ctx) => {
    const denied = rejectCallerSessionsRootDir(args);
    if (denied) return denied;
    try {
      return xraySession(String(args?.target ?? args?.path ?? args?.id ?? args?.name ?? ""), {
        from: args?.from,
        to: args?.to,
        limit: args?.limit,
        maxChars: args?.maxChars,
        cwd: typeof args?.cwd === "string" && args.cwd.trim() ? args.cwd : ctx?.cwd,
      });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  // Wave E2b: Clean-room MIT Delta CLI provenance & multiplayer bridge
  registerDeltaBridgeOps(bridge, undefined, options.getActiveTools);
  registerLabBridgeOps(bridge);
  return { libStore };
}

function registerLabBridgeOps(bridge: Map<string, CodemodeBridgeHandler>, fallbackCwd?: string): void {
  const resolveBaseCwd = (args: any, ctx: any): string =>
    typeof args?.cwd === "string" && args.cwd.trim()
      ? resolveEffectiveCwd(args.cwd, ctx?.cwd ?? fallbackCwd, ctx)
      : (ctx?.cwd ?? fallbackCwd ?? process.cwd());
  bridge.set("lab.status", async (args, ctx) => {
    try {
      return getLabStatus({
        baseCwd: resolveBaseCwd(args, ctx),
        sessionId: resolveLabSessionId(ctx),
        ...(typeof args?.branch === "string" && args.branch.trim() ? { branch: args.branch.trim() } : {}),
        includeDeps: args?.includeDeps === true,
      });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  bridge.set("lab.list", async (args, ctx) => {
    try {
      return listLabs({
        baseCwd: resolveBaseCwd(args, ctx),
        sessionId: resolveLabSessionId(ctx),
      });
    } catch (error) {
      return { ok: false, active: false, labs: [], branches: [], error: error instanceof Error ? error.message : String(error) };
    }
  });
  bridge.set("lab.diff", async (args, ctx) => {
    try {
      const paths = Array.isArray(args?.paths)
        ? args.paths.map((p: unknown) => String(p))
        : typeof args?.path === "string" && args.path.trim()
          ? [args.path.trim()]
          : undefined;
      return getLabDiff({
        baseCwd: resolveBaseCwd(args, ctx),
        sessionId: resolveLabSessionId(ctx),
        ...(typeof args?.branch === "string" && args.branch.trim() ? { branch: args.branch.trim() } : {}),
        ...(typeof args?.from === "string" && args.from.trim() ? { from: args.from.trim() } : {}),
        ...(typeof args?.to === "string" && args.to.trim() ? { to: args.to.trim() } : {}),
        ...(typeof args?.vs === "string" && args.vs.trim() ? { vs: args.vs.trim() } : {}),
        ...(paths ? { paths } : {}),
        includeDeps: args?.includeDeps === true,
      });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  bridge.set("lab.promote", async (args, ctx) => {
    try {
      const paths = Array.isArray(args?.paths)
        ? args.paths.map((p: unknown) => String(p))
        : typeof args?.path === "string" && args.path.trim()
          ? [args.path.trim()]
          : undefined;
      return await promoteLabAsync({
        baseCwd: resolveBaseCwd(args, ctx),
        sessionId: resolveLabSessionId(ctx),
        ...(typeof args?.branch === "string" && args.branch.trim() ? { branch: args.branch.trim() } : {}),
        ...(paths ? { paths } : {}),
        ...(args?.force === true ? { force: true } : {}),
      });
    } catch (error) {
      return { ok: false, promotedFiles: [], error: error instanceof Error ? error.message : String(error) };
    }
  });
  bridge.set("lab.sync", async (args, ctx) => {
    try {
      const paths = Array.isArray(args?.paths)
        ? args.paths.map((p: unknown) => String(p))
        : typeof args?.path === "string" && args.path.trim()
          ? [args.path.trim()]
          : undefined;
      return await syncLabAsync({
        baseCwd: resolveBaseCwd(args, ctx),
        sessionId: resolveLabSessionId(ctx),
        ...(typeof args?.branch === "string" && args.branch.trim() ? { branch: args.branch.trim() } : {}),
        ...(paths ? { paths } : {}),
      });
    } catch (error) {
      return {
        ok: false,
        active: false,
        labRoot: null,
        syncedFiles: [],
        fastForwardedFiles: [],
        mergedFiles: [],
        createdFiles: [],
        deletedFiles: [],
        conflicts: [],
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });
  bridge.set("lab.reset", async (args, ctx) => {
    try {
      return resetLab({
        baseCwd: resolveBaseCwd(args, ctx),
        sessionId: resolveLabSessionId(ctx),
        ...(typeof args?.branch === "string" && args.branch.trim() ? { branch: args.branch.trim() } : {}),
        ...(args?.all === true ? { all: true } : {}),
      });
    } catch (error) {
      return { ok: false, removed: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  bridge.set("lab.compare", async (args, ctx, signal) => {
    try {
      return await runLabCompare({
        baseCwd: resolveBaseCwd(args, ctx),
        sessionId: resolveLabSessionId(ctx),
        ...(Array.isArray(args?.branches) ? { branches: args.branches.map(String) } : {}),
        ...(args?.patches && typeof args.patches === "object" ? { patches: args.patches } : {}),
        ...(typeof args?.test === "string" ? { test: args.test } : {}),
        ...(args?.lsp !== undefined ? { lsp: args.lsp } : {}),
        ...(args?.bench !== undefined ? { bench: args.bench } : {}),
        ...(typeof args?.timeoutMs === "number" ? { timeoutMs: args.timeoutMs } : {}),
        ctx,
        signal,
      });
    } catch (error) {
      return { ok: false, candidates: [], matrix: [], summary: "", error: error instanceof Error ? error.message : String(error) };
    }
  });
  bridge.set("lab.bisect", async (args, ctx) => {
    try {
      return await runLabBisect({
        baseCwd: resolveBaseCwd(args, ctx),
        sessionId: resolveLabSessionId(ctx),
        ...(typeof args?.good === "string" ? { good: args.good } : {}),
        ...(typeof args?.bad === "string" ? { bad: args.bad } : {}),
        check: String(args?.check ?? ""),
        ...(Array.isArray(args?.paths) ? { paths: args.paths.map(String) } : {}),
        ...(typeof args?.timeoutMs === "number" ? { timeoutMs: args.timeoutMs } : {}),
        ctx,
      });
    } catch (error) {
      return { ok: false, status: "error", good: String(args?.good ?? "HEAD"), bad: String(args?.bad ?? "current"), totalHunks: 0, probesRun: 0, culpritHunks: [], culpritFiles: [], minimalDiff: "", error: error instanceof Error ? error.message : String(error) };
    }
  });
  bridge.set("patch.lsp", async (args, ctx, signal) => {
    try {
      return await runPatchLspOverlay({
        baseCwd: resolveBaseCwd(args, ctx),
        sessionId: resolveLabSessionId(ctx),
        files: args?.files && typeof args.files === "object" ? args.files : {},
        ...(Array.isArray(args?.paths) ? { paths: args.paths.map(String) } : {}),
        ctx,
        signal,
      });
    } catch (error) {
      return { ok: false, clean: false, errors: 1, error: error instanceof Error ? error.message : String(error) };
    }
  });
}

const INTERPRETERS = new Set(["quickjs", "node", "python3", "v8"]);
type CodemodeInterpreter = "quickjs" | "node" | "python3" | "v8";

const continuationInstructions = "Shell continuation: the foreground wait is 60 seconds. Unfinished scripts continue as session-local jobs; this wait never stops execution. " +
  "For an immediate job receipt, put // @background on the first line of raw JavaScript/TypeScript, or set background:true in JSON arguments. Shell removes only that directive; optional native // @options follows it (internal QuickJS max_output_tokens defaults to 64000; ACP-safe structural Evidence cap is <=10,500 tokens (~42,000 bytes)). " +
  "Pass structured payloads via `data` (frozen `globalThis.data` in V8/Node/QuickJS, `jeito.data` in Python 3, or `JEITO_DATA_PATH` JSON). " +
  "Default runtime is persistent Node 24 V8 REPL (`interpreter: \"v8\"`, live `[heap:]` across turns, resilient `.tsx`/`.css`/tsconfig loader); set `interpreter: \"node\" | \"quickjs\" | \"python3\"` for isolated Node 24, sandboxed QuickJS, or Python 3 (`builtins.jeito` / `import jeito`, auto-uses `./.venv`) bounded to <=10,500 tokens (~42,000 bytes). " +
  "Foreground native progress stays live. Once backgrounded, jobs({id,wait,delta,filter,lines,signal}) returns the newest unread native progress snapshot without replaying it on every poll. " +
  "Every executed script is saved as a monotonic cm-N cell; failed runs include a numbered error excerpt around the failing line (1:1 parity across V8, QuickJS, Node 24, and Python 3). " +
  "Patch any cell without rewriting: start the code with // @patch cm-N, // @patch cm-N:A..B, or // @patch _last (composing after // @background), then edit-tool hunks REPLACE MATCH:\\n-old\\n+new, REPLACE N..M:, INSERT BEFORE|AFTER N:, or DELETE N..M with + rows, numbered against that cell's original lines.";

const BACKGROUND_DIRECTIVE = /^[ \t]*\/\/ @background[ \t]*(?:\r?\n|$)/;
const OPTIONS_DIRECTIVE_LINE = /^([ \t]*\/\/ @options:[ \t]*)(\{[^\r\n]*\})([ \t]*)(\r?\n|$)/;
const STRICT_PROLOGUE = /^([ \t]*(?:"use strict"|'use strict')[ \t]*)(;?)([ \t]*)/;
const PI_MISLEADING_HEADER_RE = /(?:Run JavaScript that calls other tools\. The input is raw JavaScript \(not JSON, no code fence\), run as an async function body in a QuickJS sandbox: top-level `await` and `return` work\. No Node, file system, network, or timers\.|Run JavaScript in a sandbox: the input is the raw body of an async function \(not JSON, no code fence\)\.)/;

/** Zero-newline prelude injecting polyfills, pack, all, fs, s1, survey, spill, lib, code/docs/verify/tx/web/sh, and compact grep while keeping QuickJS stack lines 1:1 with user cm-N cells. */
export const CODEMODE_PRELUDE =
  `var tools=(()=>{const _t=typeof tools!=="undefined"?tools:globalThis.tools;if(!_t||typeof _t!=="object")return _t;let _wg,_wr,_wf,_wl,_wb,_wd,_wref;` +
  `const _UH="Hint: receiver is an unawaited Promise — add 'await' before calling .map()/.replace()/.slice()";` +
  `const _PM=["map","filter","flatMap","forEach","reduce","find","some","every","slice","replace","replaceAll","split","match","matchAll","trim","includes","startsWith","endsWith","indexOf","join"];` +
  `const _hp=(p)=>{if(!p||(typeof p!=="object"&&typeof p!=="function")||typeof p.then!=="function")return p;for(const m of _PM){if(m in p)continue;try{Object.defineProperty(p,m,{enumerable:false,configurable:true,value(){try{p.catch?.(()=>{});}catch{}throw new TypeError("Cannot call ."+m+"() on an unawaited Promise. "+_UH);}});}catch{}}return p;};` +
  `globalThis.__jeito_hp=_hp;` +
  `const _arrAt=(a,i)=>{if(typeof a.at==="function")return a.at(i);const n=Math.trunc(Number(i)||0);return n<0?a[a.length+n]:a[n];};` +
  `const _dc=(r,p)=>{if(!r||typeof r!=="object"||Array.isArray(r))return r;const g=(s)=>Array.isArray(s[p])?s[p]:(p==="matches"&&s.mode==="ranked"&&Array.isArray(s.targets)?s.targets:null);if(!g(r))return r;const d=(k,desc)=>{if(Object.prototype.hasOwnProperty.call(r,k))return;try{Object.defineProperty(r,k,{enumerable:false,configurable:true,...desc});}catch{}};d(Symbol.iterator,{value(){return(g(this)||[])[Symbol.iterator]();}});d("length",{get(){const a=g(this);return a?a.length:0;}});for(const m of["map","filter","find","some","every","includes","slice","flatMap","forEach"]){d(m,{value(...a){return(g(this)||[])[m](...a);}});}d("at",{value(i){return _arrAt(g(this)||[],i);}});return r;};` +
  `const _ae=(r)=>_dc(r,"entries");` +
  `const _sl=(s)=>{if(!s)return[];const p=s.replace(/\\r\\n/g,"\\n").split("\\n");if(p.length&&p[p.length-1]==="")p.pop();return p;};` +
  `const _dr=(r)=>{if(!r||typeof r!=="object")return r;if(Array.isArray(r)){for(const x of r)_dr(x);return r;}if(Array.isArray(r.files)){for(const x of r.files)_dr(x);return r;}if(r.ok===false||r.status==="error")return r;if(!Object.prototype.hasOwnProperty.call(r,"rawText")&&!Object.prototype.hasOwnProperty.call(r,"text"))return r;const gs=(s)=>typeof s.rawText==="string"?s.rawText:(typeof s.text==="string"?s.text:"");let cs,cl;const gl=(s)=>{const src=gs(s);if(cl!==undefined&&cs===src)return cl;cs=src;cl=_sl(src);return cl;};const d=(k,desc)=>{if(Object.prototype.hasOwnProperty.call(r,k))return;try{Object.defineProperty(r,k,{enumerable:false,configurable:true,...desc});}catch{}};d("lines",{get(){return gl(this);}});d("json",{value(){const src=gs(this).trim();const isJl=/\\.(?:jsonl|ndjson)(?:[:?#]|$)/i.test(String(this.path??""));const pl=(t)=>_sl(t).map(l=>l.trim()).filter(Boolean).map(l=>JSON.parse(l));if(isJl){if(!src)return[];try{return pl(src);}catch(le){try{return JSON.parse(src);}catch{throw le;}}}try{return JSON.parse(src);}catch(se){const ne=_sl(src).map(l=>l.trim()).filter(Boolean);if(ne.length>=2){try{return ne.map(l=>JSON.parse(l));}catch{}}throw se;}}});d("at",{value(i){return _arrAt(gl(this),i);}});d("slice",{value(a,b){return gl(this).slice(a,b);}});d(Symbol.iterator,{value(){return gl(this)[Symbol.iterator]();}});d("toString",{value(){return gs(this);}});return r;};` +
  `globalThis.__jeito_dc=_dc;globalThis.__jeito_dr=_dr;` +
  `globalThis.__jeito_ae=_ae;` +
  `const _hideText=(r)=>{try{const _tx=r.text;Object.defineProperty(r,"text",{value:_tx,enumerable:false,configurable:true,writable:true});Object.defineProperty(r,"toString",{value(){return this.text;},enumerable:false,configurable:true,writable:true});}catch{}return r;};` +
  `const _hasT=(k)=>{try{return k in _t&&typeof _t[k]==="function";}catch{return false;}};` +
  `const _restore=async(name,a,r)=>{if(typeof r!=="string")return r;if(_hasT("__jeito_rt")){try{const res=await _t.__jeito_rt({op:"tool.restoreStructured",args:{tool:name,args:a?.[0],rawText:r}});if(res&&res.ok&&res.value&&typeof res.value==="object")return res.value;}catch{}}if(name==="read"){const m=/^\\[([^\\n#\\]]+)#([0-9A-F]{8})\\]\\n/.exec(r);if(m)return{ok:true,exists:true,status:"success",path:m[1],hash:m[2],text:r,raw:false,full:true,complete:!r.includes("[ACP guardrail:")};}return r;};` +
  `if(_hasT("grep")){const _og=_t.grep;_wg=(...a)=>_hp((async()=>{let r=await _og(...a);r=await _restore("grep",a,r);if(r&&typeof r==="object"){if(typeof r.text==="string"&&((Array.isArray(r.matches)&&r.matches.length>0)||(Array.isArray(r.groups)&&r.groups.length>0))){_hideText(r);}if(Array.isArray(r.matches)&&Array.isArray(r.groups)){r.groups=r.groups.map(g=>{if(!g||typeof g!=="object")return g;const gm=Array.isArray(g.matches)?g.matches:undefined;const{matches:_m,...rest}=g;const out={...rest,matchCount:gm?gm.length:(g.matchCount??0)};if(gm){try{Object.defineProperty(out,"matches",{value:gm,enumerable:false,configurable:true,writable:true});}catch{}}return out;});}_dc(r,"matches");}return r;})());}` +
  `if(_hasT("read")){const _or=_t.read;const _isExpFull=(arg)=>Boolean(arg&&typeof arg==="object"&&(arg.full===true||arg.mode==="full"||(typeof arg.path==="string"&&/:full(?::raw)?$/i.test(arg.path))));const _deriveRaw=(obj)=>{if(!obj||typeof obj.text!=="string")return undefined;if(obj.raw===true)return obj.text;const lines=obj.text.split("\\n");const out=[];let saw=false;for(let i=0;i<lines.length;i++){const line=lines[i];if(i===0&&/^\\[[^\\]]+\\]$/.test(line))continue;const m=/^(\\d+):(.*)$/.exec(line);if(m){saw=true;out.push(m[2]);}}return saw?out.join("\\n"):undefined;};const _attachRaw=(obj)=>{if(!obj||typeof obj!=="object")return;if(obj.ok===false||obj.status==="error"){const errMsg=String(obj.error||obj.message||(typeof obj.text==="string"&&obj.text.trim())||"unknown error");const target=typeof obj.path==="string"&&obj.path?" ("+obj.path+")":"";const msg="Read failed"+target+": "+errMsg;try{Object.defineProperty(obj,"rawText",{enumerable:false,configurable:true,get(){throw new Error(msg);}});if(obj.text===undefined){Object.defineProperty(obj,"text",{enumerable:false,configurable:true,get(){throw new Error(msg);}});}}catch{}return;}if(Object.prototype.hasOwnProperty.call(obj,"rawText")){const v=obj.rawText;if(obj.raw===true){obj.rawText=typeof v==="string"?v:String(v??"");}else{try{delete obj.rawText;Object.defineProperty(obj,"rawText",{enumerable:false,configurable:true,get(){return v;}});}catch{}}return;}if(obj.status==="omitted"||obj.summarized)return;const _drRaw=typeof obj.text==="string"?_deriveRaw(obj):undefined;if(_drRaw!==undefined){if(obj.raw===true){obj.rawText=_drRaw;}else{try{Object.defineProperty(obj,"rawText",{enumerable:false,configurable:true,get(){return _deriveRaw(this);}});}catch{}}}};_wr=(...a)=>_hp((async()=>{let r=await _or(...a);r=await _restore("read",a,r);if(r&&typeof r==="object"){const req=a?.[0];if(!Array.isArray(r.files)){if(_isExpFull(req))r.explicitFull=true;_attachRaw(r);_dr(r);}else{if(typeof r.text==="string")_hideText(r);const reqPaths=Array.isArray(req?.paths)?req.paths:[];for(let i=0;i<r.files.length;i++){const f=r.files[i];if(f&&typeof f==="object"&&(_isExpFull(req)||(typeof reqPaths[i]==="string"&&/:full(?::raw)?$/i.test(reqPaths[i]))))f.explicitFull=true;_attachRaw(f);_dr(f);}}}return r;})());}` +
  `if(_hasT("find")){const _of=_t.find;_wf=(...a)=>_hp((async()=>{const r=await _of(...a);if(r&&typeof r==="object"&&Array.isArray(r.entries)&&typeof r.text==="string")_hideText(r);return _ae(r);})());}` +
  `if(_hasT("ls")){const _ol=_t.ls;_wl=(...a)=>_hp((async()=>{let r=await _ol(...a);r=await _restore("ls",a,r);if(r&&typeof r==="object"&&Array.isArray(r.entries)&&typeof r.text==="string")_hideText(r);return _ae(r);})());}` +
  `if(_hasT("diff")){const _od=_t.diff;_wd=(...a)=>_hp((async()=>{const r=await _od(...a);return await _restore("diff",a,r);})());}` +
  `if(_hasT("refs")){const _oref=_t.refs;_wref=(...a)=>_hp((async()=>{const r=await _oref(...a);return await _restore("refs",a,r);})());}` +
  `let _wds;if(_hasT("docs_search")){const _ods=_t.docs_search;_wds=(...a)=>_hp((async()=>{let r=await _ods(...a);r=await _restore("docs_search",a,r);return _dc(r,"hits");})());}` +
  `if(_hasT("bash")){const _ob=_t.bash;const _stripAnsi=(s)=>typeof s==="string"?s.replace(/\\x1b\\[[0-9;]*m/g,""):s;const _hideK=(o,k)=>{if(!o||typeof o!=="object"||!Object.prototype.hasOwnProperty.call(o,k))return;const v=o[k];try{Object.defineProperty(o,k,{value:v,enumerable:false,configurable:true,writable:true});}catch{}};_wb=(...a)=>_hp((async()=>{let r=await _ob(...a);r=await _restore("bash",a,r);if(typeof r==="string")return _stripAnsi(r);if(r&&typeof r==="object"){if(typeof r.output==="string")r.output=_stripAnsi(r.output);if(typeof r.text==="string")r.text=_stripAnsi(r.text);_hideK(r,"recovery");if(r.captureComplete===true)_hideK(r,"captureComplete");_hideK(r,"capturedBytes");_hideK(r,"outputBytes");_hideK(r,"shownBytes");if(!r.omittedBytes)_hideK(r,"omittedBytes");if(typeof r.output==="string"&&typeof r.text==="string")_hideK(r,"text");}return r;})());}` +
  `if(!_wg&&!_wr&&!_wf&&!_wl&&!_wb&&!_wd&&!_wref&&!_wds&&!_hasT("__jeito_rt"))return _t;` +
  `const _wj=(opts={})=>_hp((async()=>{const _normJ=(v)=>{if(v&&typeof v==="object"){if(v.ok===undefined)v.ok=!v.isError;if(v.status===undefined)v.status=v.ok?"inspected":"failed";if(v.text===undefined&&typeof v.output==="string")v.text=v.output;return v;}return v;};if(_hasT("jobs")){let r=await _t.jobs(opts);r=await _restore("jobs",[opts],r);return _normJ(r);}if(_hasT("__jeito_rt"))return _normJ(await _t.__jeito_rt({op:"shell.jobs",args:opts&&typeof opts==="object"?opts:{}}));throw new Error("jobs tool unavailable");})());` +
  `return new Proxy(Object.create(null),{get(_o,p){if(p==="grep"&&_wg)return _wg;if(p==="read"&&_wr)return _wr;if(p==="find"&&_wf)return _wf;if(p==="ls"&&_wl)return _wl;if(p==="diff"&&_wd)return _wd;if(p==="refs"&&_wref)return _wref;if(p==="docs_search"&&_wds)return _wds;if(p==="bash"&&_wb)return _wb;if(p==="jobs")return _wj;const v=_t[p];return typeof v==="function"?(...a)=>_hp(v.apply(_t,a)):v;},has(_o,p){return p==="jobs"||p in _t;},ownKeys(){const ks=Reflect.ownKeys(_t);return ks.includes("jobs")?ks:[...ks,"jobs"];},getOwnPropertyDescriptor(_o,p){if(p==="jobs"&&!(p in _t))return{value:_wj,writable:false,enumerable:true,configurable:true};const d=Object.getOwnPropertyDescriptor(_t,p);return d?{...d,configurable:true}:undefined;}});})();` +
  `(()=>{` +
  `if(!("data" in globalThis))globalThis.data=Object.freeze({});` +
  // URLSearchParams & URL zero-newline polyfills
  `if(typeof globalThis.URLSearchParams==="undefined"){` +
  `class _USP{constructor(init=""){this._p=[];if(typeof init==="string"){const s=init.startsWith("?")?init.slice(1):init;if(s)for(const part of s.split("&")){if(!part)continue;const eq=part.indexOf("=");const k=eq<0?part:part.slice(0,eq),v=eq<0?"":part.slice(eq+1);this._p.push([decodeURIComponent(k.replace(/\\+/g," ")),decodeURIComponent(v.replace(/\\+/g," "))]);}}else if(init&&typeof init[Symbol.iterator]==="function"){for(const pair of init){if(pair&&pair.length>=2)this._p.push([String(pair[0]),String(pair[1])]);}}else if(init&&typeof init==="object"){for(const[k,v]of Object.entries(init))this._p.push([String(k),String(v)]);}}` +
  `get size(){return this._p.length;}append(k,v){this._p.push([String(k),String(v)]);this._cb?.();}delete(k){const ks=String(k);this._p=this._p.filter(p=>p[0]!==ks);this._cb?.();}get(k){const ks=String(k);const f=this._p.find(p=>p[0]===ks);return f?f[1]:null;}getAll(k){const ks=String(k);return this._p.filter(p=>p[0]===ks).map(p=>p[1]);}has(k){const ks=String(k);return this._p.some(p=>p[0]===ks);}set(k,v){const ks=String(k),vs=String(v);let done=false;const next=[];for(const p of this._p){if(p[0]===ks){if(!done){next.push([ks,vs]);done=true;}}else next.push(p);}if(!done)next.push([ks,vs]);this._p=next;this._cb?.();}sort(){this._p.sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0);this._cb?.();}entries(){return this._p[Symbol.iterator]();}keys(){return this._p.map(p=>p[0])[Symbol.iterator]();}values(){return this._p.map(p=>p[1])[Symbol.iterator]();}forEach(fn,t){for(const[k,v]of this._p)fn.call(t,v,k,this);}[Symbol.iterator](){return this.entries();}toString(){return this._p.map(([k,v])=>encodeURIComponent(k)+"="+encodeURIComponent(v)).join("&");}}` +
  `globalThis.URLSearchParams=_USP;}` +
  `if(typeof globalThis.URL==="undefined"){` +
  `class _URL{constructor(input,base){let raw=String(input);const m=/^([a-zA-Z][a-zA-Z0-9+.-]*):(\\/\\/)?([^\\/?#]*)([^?#]*)(\\?[^#]*)?(#.*)?$/.exec(raw);if(!m&&base!==undefined){const b=new _URL(base);if(raw.startsWith("//"))raw=b.protocol+raw;else if(raw.startsWith("/"))raw=b.origin+raw;else if(raw.startsWith("?"))raw=b.origin+b.pathname+raw;else if(raw.startsWith("#"))raw=b.origin+b.pathname+b.search+raw;else{const dir=b.pathname.replace(/[^/]*$/,"");raw=b.origin+dir+raw;}}const p=/^([a-zA-Z][a-zA-Z0-9+.-]*):(\\/\\/)?([^\\/?#]*)([^?#]*)(\\?[^#]*)?(#.*)?$/.exec(raw);if(!p)throw new TypeError("Invalid URL: "+input);this.protocol=p[1].toLowerCase()+":";const authHost=p[3]||"";const at=authHost.lastIndexOf("@");const creds=at>=0?authHost.slice(0,at):"";const hostPort=at>=0?authHost.slice(at+1):authHost;const ci=creds.indexOf(":");this.username=ci>=0?creds.slice(0,ci):creds;this.password=ci>=0?creds.slice(ci+1):"";const colon=hostPort.lastIndexOf(":");if(colon>=0&&!hostPort.endsWith("]")){this.hostname=hostPort.slice(0,colon).toLowerCase();this.port=hostPort.slice(colon+1);}else{this.hostname=hostPort.toLowerCase();this.port="";}this.host=this.port?this.hostname+":"+this.port:this.hostname;this.origin=(p[2]?this.protocol+"//"+this.host:"null");const segs=(p[4]||(p[2]?"/":"")).split("/"),norm=[];for(const s of segs){if(s===".")continue;if(s===".."){if(norm.length>1)norm.pop();}else norm.push(s);}this.pathname=norm.join("/")||(p[2]?"/":"");this._search=p[5]||"";this.hash=p[6]||"";this.searchParams=new globalThis.URLSearchParams(this._search);this.searchParams._cb=()=>{const s=this.searchParams.toString();this._search=s?"?"+s:"";};}` +
  `get search(){return this._search;}set search(v){const s=String(v||"");this._search=s?(s.startsWith("?")?s:"?"+s):"";this.searchParams=new globalThis.URLSearchParams(this._search);this.searchParams._cb=()=>{const q=this.searchParams.toString();this._search=q?"?"+q:"";};}` +
  `get href(){const auth=this.username?(this.password?this.username+":"+this.password+"@":this.username+"@"):"";const lead=this.host?this.protocol+"//"+auth+this.host:this.protocol;return lead+this.pathname+this._search+this.hash;}toString(){return this.href;}toJSON(){return this.href;}}` +
  `globalThis.URL=_URL;}` +
  // TextEncoder & TextDecoder zero-newline polyfills
  `if(typeof globalThis.TextEncoder==="undefined"){` +
  `class _TE{constructor(){this.encoding="utf-8";}encode(str=""){const s=String(str),out=[];for(let i=0;i<s.length;i++){let c=s.charCodeAt(i);if(c>=0xd800&&c<=0xdbff&&i+1<s.length){const lo=s.charCodeAt(i+1);if(lo>=0xdc00&&lo<=0xdfff){c=0x10000+((c-0xd800)<<10)+(lo-0xdc00);i++;}}if(c<0x80)out.push(c);else if(c<0x800)out.push(0xc0|(c>>6),0x80|(c&0x3f));else if(c<0x10000)out.push(0xe0|(c>>12),0x80|((c>>6)&0x3f),0x80|(c&0x3f));else out.push(0xf0|(c>>18),0x80|((c>>12)&0x3f),0x80|((c>>6)&0x3f),0x80|(c&0x3f));}return new Uint8Array(out);}encodeInto(s,dst){const b=this.encode(s),n=Math.min(b.length,dst.length);dst.set(b.subarray(0,n));return{read:s.length,written:n};}}` +
  `globalThis.TextEncoder=_TE;}` +
  `if(typeof globalThis.TextDecoder==="undefined"){` +
  `class _TD{constructor(enc="utf-8"){this.encoding=String(enc).toLowerCase();}decode(buf){if(!buf)return"";const b=buf instanceof Uint8Array?buf:ArrayBuffer.isView(buf)?new Uint8Array(buf.buffer,buf.byteOffset,buf.byteLength):new Uint8Array(buf);let out="",i=0;while(i<b.length){const c=b[i++];if(c<0x80)out+=String.fromCharCode(c);else if((c&0xe0)===0xc0&&i<b.length){out+=String.fromCharCode(((c&0x1f)<<6)|(b[i++]&0x3f));}else if((c&0xf0)===0xe0&&i+1<b.length){out+=String.fromCharCode(((c&0x0f)<<12)|((b[i++]&0x3f)<<6)|(b[i++]&0x3f));}else if((c&0xf8)===0xf0&&i+2<b.length){const cp=(((c&0x07)<<18)|((b[i++]&0x3f)<<12)|((b[i++]&0x3f)<<6)|(b[i++]&0x3f))-0x10000;out+=String.fromCharCode(0xd800|(cp>>10),0xdc00|(cp&0x3ff));}else out+="\\ufffd";}return out;}}` +
  `globalThis.TextDecoder=_TD;}` +
  // structuredClone zero-newline polyfill
  `if(typeof globalThis.structuredClone==="undefined"){` +
  `const _sc=(v,m=new WeakMap())=>{if(v===null||typeof v!=="object")return v;if(m.has(v))return m.get(v);if(v instanceof Date)return new Date(v.getTime());if(v instanceof RegExp)return new RegExp(v.source,v.flags);if(v instanceof ArrayBuffer)return v.slice(0);if(ArrayBuffer.isView(v))return new v.constructor(v.buffer.slice(v.byteOffset,v.byteOffset+v.byteLength));if(v instanceof Map){const r=new Map();m.set(v,r);for(const[k,val]of v)r.set(_sc(k,m),_sc(val,m));return r;}if(v instanceof Set){const r=new Set();m.set(v,r);for(const val of v)r.add(_sc(val,m));return r;}if(Array.isArray(v)){const r=[];m.set(v,r);for(let i=0;i<v.length;i++)r[i]=_sc(v[i],m);return r;}const r={};m.set(v,r);for(const k of Object.keys(v))r[k]=_sc(v[k],m);return r;};` +
  `globalThis.structuredClone=(v)=>_sc(v);}` +
  // Polymorphic all(array | plainObj | pageFn, opts?)
  `if(typeof globalThis.all==="undefined"){` +
  `const _sr=(e)=>e instanceof Error?e.message:String(e);` +
  `globalThis.all=async(x,o)=>{if(Array.isArray(x)){if(o?.settle===true){const rs=await Promise.allSettled(x.map(v=>Promise.resolve(v)));return rs.map(r=>r.status==="fulfilled"?{ok:true,value:r.value}:{ok:false,error:_sr(r.reason)});}return await Promise.all(x);}if(typeof x==="function"){const maxPages=Math.max(1,Math.floor(o?.maxPages??10));const items=[];let cursor=o?.cursor,pages=0,complete=true;while(pages<maxPages){const res=await x(cursor,pages);pages++;if(Array.isArray(res)){items.push(...res);if(!res.length)break;cursor=pages;if(pages>=maxPages)complete=false;continue;}if(!res||typeof res!=="object")break;if(res.complete===false)complete=false;const chunk=res.items??res.entries??res.results??res.matches??res.files??res.data;if(Array.isArray(chunk))items.push(...chunk);const next=res.nextCursor??res.cursor??res.nextPage??res.next;if(res.hasMore===false||next===undefined||next===null||next===""||next===cursor)break;cursor=next;if(pages>=maxPages){complete=false;break;}}return{items,pages,complete};}if(x&&typeof x==="object"){if(typeof globalThis.batch==="function")return await globalThis.batch(x,o);const entries=Object.entries(x);if(o?.settle===true){const rs=await Promise.allSettled(entries.map(([,v])=>Promise.resolve(v)));const out={};for(let i=0;i<entries.length;i++){const r=rs[i];out[entries[i][0]]=r.status==="fulfilled"?{ok:true,value:r.value}:{ok:false,error:_sr(r.reason)};}return out;}const vals=await Promise.all(entries.map(([,v])=>Promise.resolve(v)));const out={};for(let i=0;i<entries.length;i++)out[entries[i][0]]=vals[i];return out;}return x;};}` +
  // pack(value, maxTokens = 22000) structural zero-newline packer
  `if(typeof globalThis.pack==="undefined"){` +
  `const _hi=(v,d=0)=>{if(d>8||!v||typeof v!=="object")return false;if(Array.isArray(v))return v.some(x=>_hi(x,d+1));if(v.complete===false)return true;return Object.values(v).some(x=>_hi(x,d+1));};` +
  `const _jl=(v)=>{try{const s=JSON.stringify(v);return s?s.length:0;}catch{return 0;}};` +
  `const _pa=(arr,lim)=>{const kept=[];let used=2;for(let i=0;i<arr.length;i++){const sz=_jl(arr[i])+(kept.length?1:0);if(used+sz<=lim){kept.push(arr[i]);used+=sz;}else return{kept,omitted:arr.length-kept.length,truncated:true};}return{kept,omitted:0,truncated:false};};` +
  `const _pv=(val,lim)=>{const inc=_hi(val);if(_jl(val)<=lim){if(inc&&val&&typeof val==="object"){if(Array.isArray(val)){const w={items:val,complete:false};if(_jl(w)<=lim)return w;}else{return val.complete!==false?{...val,complete:false}:val;}}else return val;}if(typeof val==="string"){const h=Math.max(32,Math.floor((lim-48)*0.7)),t=Math.max(16,lim-48-h);return val.slice(0,h)+"…[packed: omitted "+(val.length-h-t)+" chars]…"+val.slice(-t);}if(Array.isArray(val)){const r=_pa(val,Math.max(128,lim-160));return{items:r.kept,totalItems:val.length,shownItems:r.kept.length,omittedItems:r.omitted,omittedCount:r.omitted,complete:false};}if(val&&typeof val==="object"){const entries=Object.entries(val),out={},sm=[],lg=[],omit=[],pm={},rawKb=[];for(const[k,v]of entries){const vb=_jl(v);if(k!=="_keyBytes")rawKb.push([k,vb]);const sz=vb+k.length+6;if(sz<=512&&(typeof v!=="object"||v===null))sm.push([k,v,sz]);else lg.push([k,v,sz]);}rawKb.sort((a,b)=>b[1]-a[1]);const kb=Object.fromEntries(rawKb.slice(0,30));let rem=Math.max(256,lim-240-Math.min(_jl(kb)+16,Math.floor(lim*0.25)));for(const[k,v,sz]of sm){if(sz<=rem){out[k]=v;rem-=sz;}else omit.push(k);}lg.sort((a,b)=>a[2]-b[2]);for(let i=0;i<lg.length;i++){const[k,v,sz]=lg[i],left=lg.length-i,ov=k.length+6;if(sz<=rem){out[k]=v;rem-=sz;continue;}const sh=Math.floor((rem-ov)/Math.max(1,left));if(sh<96){omit.push(k);continue;}if(Array.isArray(v)){const r=_pa(v,sh);out[k]=r.kept;if(r.truncated)pm[k]={shown:r.kept.length,total:v.length,omitted:r.omitted};rem-=_jl(r.kept)+ov;}else if(typeof v==="string"){out[k]=_pv(v,sh);pm[k]={truncated:true};rem-=_jl(out[k])+ov;}else if(v&&typeof v==="object"){out[k]=_pv(v,sh);pm[k]={truncated:true};rem-=_jl(out[k])+ov;}else omit.push(k);}out.complete=false;if(Object.keys(pm).length)out._packed=pm;if(omit.length)out._omittedKeys=omit;if(rawKb.length&&!Object.prototype.hasOwnProperty.call(out,"_keyBytes"))out._keyBytes=kb;return out;}return val;};` +
  `globalThis.pack=(v,maxTokens=10500)=>_pv(v,Math.max(256,Math.floor((Number(maxTokens)||10500)*4)));}` +
  // shape(value, opts?) compact recursive schema skeleton (<=30L)
  `if(typeof globalThis.shape==="undefined"){` +
  `globalThis.shape=(val,opts={})=>{const md=Math.max(1,Math.min(8,Math.floor(opts?.maxDepth??4))),mk=Math.max(1,Math.min(60,Math.floor(opts?.maxKeys??20))),ml=Math.max(4,Math.min(120,Math.floor(opts?.maxLines??30))),seen=new WeakSet();const d=(v,dep)=>{if(v===null)return"null";if(v===undefined)return"undefined";const t=typeof v;if(t!=="object")return t;if(v instanceof Date)return"Date";if(v instanceof RegExp)return"RegExp";if(seen.has(v))return"[Circular]";seen.add(v);try{if(Array.isArray(v)){if(!v.length)return"Array(0)";if(dep>=md)return"Array("+v.length+")";const smp=v.slice(0,12);if(smp.every(x=>x&&typeof x==="object"&&!Array.isArray(x))){const kt=new Map(),kc=new Map();for(const o of smp)for(const k of Object.keys(o)){if(!kt.has(k))kt.set(k,new Set());kc.set(k,(kc.get(k)||0)+1);kt.get(k).add(d(o[k],dep+1));}const fs=[...kt.keys()].slice(0,mk).map(k=>k+(kc.get(k)<smp.length?"?":"")+": "+[...kt.get(k)].slice(0,3).join(" | "));return"Array("+v.length+")<{ "+fs.join(", ")+" }>";}return"Array("+v.length+")<"+[...new Set(smp.map(x=>d(x,dep+1)))].slice(0,4).join(" | ")+">";}const ks=Object.keys(v);if(!ks.length)return"{}";if(dep>=md)return"{ ... "+ks.length+" keys }";return"{ "+ks.slice(0,mk).map(k=>k+": "+d(v[k],dep+1)).join(", ")+(ks.length>mk?", ... +"+(ks.length-mk)+" keys":"")+" }";}finally{seen.delete(v);}};const ls=d(val,0).split("\\n");return ls.length<=ml?ls.join("\\n"):ls.slice(0,ml-1).join("\\n")+"\\n... (+"+(ls.length-ml+1)+" more lines)";};}` +
  // fs.*
  // fs.*
  `if(!globalThis.fs&&typeof tools!=="undefined"){` +
  `const _getTool=(k)=>{try{return k in tools&&typeof tools[k]==="function"?tools[k]:undefined;}catch{return undefined;}};` +
  `const _fsRt=async(op,args)=>{const _fn=_getTool("__jeito_rt");if(!_fn)throw new Error("Codemode helper '"+op+"' requires __jeito_rt (unavailable in this restricted subagent profile). Use direct tools (read/grep/bash) instead.");return await _fn({op,args:args??{}});};` +
  `const _hp=globalThis.__jeito_hp||(x=>x);` +
  `const _fs={` +
  `read(p){return _hp((async()=>{const s=String(p);const r=await tools.read({path:s.includes(":raw")?s:s+":raw"});if(r&&typeof r==="object"&&(r.status==="error"||r.ok===false))throw new Error(r.error||"fs.read failed");return typeof r==="string"?r:(r?.rawText??r?.raw??r?.text??"");})());},` +
  `readText(p){return _fs.read(p);},` +
  `readJson(p){return _hp((async()=>{const s=String(p);if(_getTool("__jeito_rt")){const r=await _fsRt("fs.readJson",{path:s});if(r&&r.ok===false)throw new Error(r.error||"fs.readJson failed");return r?.value;}return JSON.parse(await _fs.read(s));})());},` +
  `exists(p){return _hp((async()=>{const s=String(p);if(_getTool("__jeito_rt")){try{const br=await _fsRt("fs.statBatch",{paths:[s]});if(br&&br.ok!==false&&Array.isArray(br.results)&&br.results[0])return Boolean(br.results[0].exists&&!br.results[0].refused);}catch{}}try{const r=await tools.read({path:s+":1..1:raw"});if(!(r&&typeof r==="object"&&(r.status==="error"||r.ok===false)))return true;if(!/director|EISDIR/i.test(String(r.error??"")))return false;}catch(e){if(!/director|EISDIR/i.test(String(e?.message??e??"")))return false;}try{const _ls=_getTool("ls");const d=_ls?await _ls({path:s}):await _fsRt("nav.ls",{path:s});return !(d&&typeof d==="object"&&(d.status==="error"||d.ok===false));}catch{return false;}})());},` +
  `stat(p){return _hp((async()=>{const s=String(p);if(_getTool("__jeito_rt")){try{const br=await _fsRt("fs.statBatch",{paths:[s]});if(br&&br.ok!==false&&Array.isArray(br.results)&&br.results[0]){const e=br.results[0];if(e.refused||e.error)throw new Error(e.error||"fs.stat refused");return{exists:Boolean(e.exists),isFile:Boolean(e.isFile),isDir:Boolean(e.isDir),size:Number(e.size??0),mtimeMs:Number(e.mtimeMs??0)};}}catch(err){if(err&&/refused|secret|credential|outside allowed/i.test(String(err.message??err)))throw err;}}let isDir=false,exists=false;try{const r=await tools.read({path:s+":1..1:raw"});if(!(r&&typeof r==="object"&&(r.status==="error"||r.ok===false)))exists=true;else if(/director|EISDIR/i.test(String(r.error??"")))isDir=true;}catch(e){if(/director|EISDIR/i.test(String(e?.message??e??"")))isDir=true;}if(isDir){try{const _ls=_getTool("ls");const d=_ls?await _ls({path:s}):await _fsRt("nav.ls",{path:s});exists=!(d&&typeof d==="object"&&(d.status==="error"||d.ok===false));}catch{exists=false;}}return{exists,isFile:exists&&!isDir,isDir:exists&&isDir,size:0,mtimeMs:0};})());},` +
  `statBatch(paths){return _hp((async()=>{const list=(Array.isArray(paths)?paths:[paths]).map(String);if(_getTool("__jeito_rt")){try{const br=await _fsRt("fs.statBatch",{paths:list});if(br&&br.ok!==false&&Array.isArray(br.results))return br.results;}catch{}}return await Promise.all(list.map(async p=>{try{return{path:p,...(await _fs.stat(p))};}catch(e){return{path:p,exists:false,isFile:false,isDir:false,size:0,mtimeMs:0,refused:true,error:e?.message||String(e)};}}));})());},` +
  `list(p="."){return _hp((async()=>{const _ls=_getTool("ls");const r=_ls?await _ls({path:p}):await _fsRt("nav.ls",{path:p});return r?.entries??[];})());},` +
  `readdir(p=".",opts){const _p=p&&typeof p==="object"&&typeof p.path==="string"?p.path:String(p??".");return _hp(_fsRt("fs.readdir",{...(opts&&typeof opts==="object"?opts:{}),path:_p}).then(r=>{if(r&&r.ok===false)throw new Error(r.error||"fs.readdir failed");return Array.isArray(r?.entries)?r.entries:r;}));},` +
  `mkdir(p,opts){const _p=p&&typeof p==="object"&&typeof p.path==="string"?p.path:String(p??"");return _hp(_fsRt("fs.mkdir",{...(opts&&typeof opts==="object"?opts:{}),path:_p}).then(r=>{if(r&&r.ok===false)throw new Error(r.error||"fs.mkdir failed");return r;}));},` +
  `copy(src,dest,opts){const _obj=src&&typeof src==="object";const payload=_obj?src:{...(opts&&typeof opts==="object"?opts:{}),src:String(src??""),dest:String(dest??"")};return _hp(_fsRt("fs.copy",payload).then(r=>{if(r&&r.ok===false)throw new Error(r.error||"fs.copy failed");return r;}));},` +
  `write(p,content,opts){const _obj=p&&typeof p==="object";const payload=_obj?p:{...(opts&&typeof opts==="object"?opts:{}),path:String(p??""),content};return _hp(_fsRt("fs.write",payload).then(r=>{if(r&&r.ok===false)throw new Error(r.error||"fs.write failed");return r;}));},` +
  `rm(p,opts){const _obj=p&&typeof p==="object";const payload=_obj?p:{...(opts&&typeof opts==="object"?opts:{}),path:String(p??"")};return _hp(_fsRt("fs.rm",payload).then(r=>{if(r&&r.ok===false)throw new Error(r.error||"fs.rm failed");return r;}));},` +
  `readLines(p,opts){const _p=p&&typeof p==="object"&&typeof p.path==="string"?p.path:String(p??"");return _hp(_fsRt("fs.readLines",{...(opts&&typeof opts==="object"?opts:{}),path:_p}).then(r=>{if(r&&r.ok===false)throw new Error(r.error||"fs.readLines failed");return r;}));},` +
  `readJsonl(p,opts){const _p=p&&typeof p==="object"&&typeof p.path==="string"?p.path:String(p??"");return _hp(_fsRt("fs.readJsonl",{...(opts&&typeof opts==="object"?opts:{}),path:_p}).then(r=>{if(r&&r.ok===false)throw new Error(r.error||"fs.readJsonl failed");return r;}));},` +
  `updateJson(p,mutatorFn,opts){return _hp((async()=>{if(typeof mutatorFn!=="function")throw new TypeError("fs.updateJson(path, mutatorFn) requires a mutator function");const s=String(p??"").trim();if(!s)throw new Error("fs.updateJson requires a non-empty path");const rr=await _fsRt("fs.readJson",{path:s});if(rr&&rr.ok===false)throw new Error(rr.error||"fs.updateJson read failed");const doc=rr&&typeof rr==="object"&&"value" in rr?rr.value:rr;const ret=await mutatorFn(doc);const nextDoc=ret===undefined?doc:ret;const nextJson=JSON.stringify(nextDoc);if(nextJson===undefined)throw new Error("fs.updateJson mutator produced undefined");const wr=await _fsRt("fs.writeJsonAtomic",{path:s,nextJson,...(opts&&opts.allowRedactedWrite===true?{allowRedactedWrite:true}:{})});if(wr&&wr.ok===false)throw new Error(wr.error||"fs.updateJson write failed");return wr;})());},` +
  `transform(pathsOrArr,fn,opts){return _hp((async()=>{if(typeof fn!=="function")throw new TypeError("fs.transform(paths, fn) requires a transform function");const rawList=Array.isArray(pathsOrArr)?pathsOrArr:[pathsOrArr];const paths=[],seen=new Set();for(const it of rawList){const s=typeof it==="string"?it.trim():(it&&typeof it==="object"&&typeof it.path==="string"?it.path.trim():"");if(s&&!seen.has(s)){seen.add(s);paths.push(s);}}if(!paths.length)return{ok:true,files:[],modified:0,unchanged:0};const edits=[];let unchanged=0;for(const p of paths){const raw=await _fs.read(p);const next=await fn(raw,p);if(next===undefined||next===null||next===raw){unchanged++;continue;}if(typeof next!=="string")throw new TypeError("fs.transform callback must return a string");edits.push({path:p,before:raw,after:next});}if(!edits.length)return{ok:true,files:[],modified:0,unchanged};const res=await _fsRt("fs.writeBatchAtomic",{edits,...(opts&&opts.dryRun===true?{dryRun:true}:{}),...(opts&&opts.allowSyntax===true?{allowSyntax:true}:{})});if(res&&typeof res==="object"&&res.ok===false){const err=new Error(String(res.error||"fs.transform failed"));Object.assign(err,res);throw err;}return{...res,unchanged};})());}` +
  `};globalThis.fs=_fs;}` +
  // s1.* (resilient: catches 402 / Insufficient credits / missing classifier and falls back to __jeito_rt("s1.localFallback") / local BM25)
  `if(!globalThis.s1){` +
  `const _mc=new Map();` +
  `const _s1Err="s1.* requires a configured classifier model (e.g. OpenRouter API key for openrouter/liquid/d1.2).";` +
  `const _s1GetTool=(k)=>{try{return typeof tools!=="undefined"&&tools&&k in tools&&typeof tools[k]==="function"?tools[k]:undefined;}catch{return undefined;}};` +
  `const _s1RecErr=(e)=>/\\b402\\b|insufficient\\s+credits?|payment\\s+required|requires\\s+a\\s+configured\\s+classifier|classifier\\s+model\\s+not\\s+found|unknown\\s+classifier\\s+model|modelRegistry\\s+unavailable|models\\.classify\\s+is\\s+unavailable|s1\\s+classify\\s+failed|quota|rate[\\s_-]?limit|\\b429\\b|\\b50[0234]\\b|timed?\\s*out|timeout|fetch\\s+failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|unauthorized|\\b401\\b|api\\s+key|no\\s+auth/i.test(String(e?.message??e??""));` +
  `const _s1Tok=(t)=>String(t??"").replace(/([a-z0-9])([A-Z])/g,"$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(w=>w.length>=2&&!new Set(["the","and","for","with","that","this","from","are","was","not","does","into","about","yes","no"]).has(w));` +
  `const _s1Ovl=(doc,q)=>{const dt=new Set(_s1Tok(doc)),qt=[...new Set(_s1Tok(q))];if(!dt.size||!qt.length)return 0;let h=0;for(const w of qt){if(dt.has(w))h+=1;else if(w.length>=4){for(const d of dt){if(d.length>=4&&(d.startsWith(w)||w.startsWith(d))){h+=0.65;break;}}}}const c=h/qt.length,eb=String(q).trim().length>=4&&String(doc).toLowerCase().includes(String(q).trim().toLowerCase())?0.25:0;return Number(Math.min(1,c*0.85+eb+(h>0?0.12:0)).toFixed(4));};` +
  `const _s1Mark=(a)=>{try{Object.defineProperty(a,"_fallback",{value:"local",enumerable:false,configurable:true});}catch{}return a;};` +
  `const _s1Local=async(op,p)=>{const _rtFn=_s1GetTool("__jeito_rt");if(_rtFn){try{const r=await _rtFn({op:"s1.localFallback",args:{op,...p}});if(r&&r.ok!==false){if(op==="filter"||op==="rank")return _s1Mark(Array.isArray(r.items)?r.items:[]);return r;}}catch{}}const _str=(v)=>typeof v==="string"?v:(v==null?"":JSON.stringify(v));const _critText=(c)=>Array.isArray(c)?c.join(" "):(c&&typeof c==="object"?(typeof c.true==="string"?c.true:Object.entries(c).map(([k,v])=>k+" "+String(v??"")).join(" ")):"");if(op==="bool"){const sc=_s1Ovl(_str(p.state),String(p.instructions??""));return{answer:sc>=0.5,probability:sc,_fallback:"local"};}if(op==="choice"){const ents=Array.isArray(p.criteria)?p.criteria.map(c=>[String(c),String(c)]):Object.entries(p.criteria??{}).map(([k,v])=>[k,k+" "+String(v??"")]);if(!ents.length)return{choice:"",scores:{},_fallback:"local"};const raw=ents.map(([k,d])=>[k,Math.max(0.01,_s1Ovl(_str(p.state)+" "+String(p.instructions??""),d))]);const sum=raw.reduce((a,[,v])=>a+v,0)||1;const scores={};let best=ents[0][0],bv=-1;for(const[k,v]of raw){const pr=Number((v/sum).toFixed(4));scores[k]=pr;if(pr>bv){bv=pr;best=k;}}return{choice:best,scores,_fallback:"local"};}if(op==="score"){const q=String(p.instructions??"")+" "+_critText(p.criteria);return{score:_s1Ovl(_str(p.state),q),_fallback:"local"};}if(op==="filter"){const th=p.opts?.threshold??0.5;const kept=Array.from(p.items??[]).map((item,i)=>({item,sc:_s1Ovl(_str(item),String(p.instructions??"")),i})).filter(x=>x.sc>=th).sort((a,b)=>b.sc-a.sc||a.i-b.i).map(x=>x.item);return _s1Mark(kept);}if(op==="rank"){const q=(String(p.rubric??"")+" "+_critText(p.opts?.criteria)).trim();const scored=Array.from(p.items??[]).map((item,index)=>({item,score:_s1Ovl(_str(item),q),index,_fallback:"local"})).sort((a,b)=>b.score-a.score||a.index-b.index);const out=p.opts?.topK>0?scored.slice(0,Math.floor(p.opts.topK)):scored;return _s1Mark(out);}return{_fallback:"local"};};` +
  `const _getM=async(o)=>{if(typeof models==="undefined"||!models)throw new Error(_s1Err);const hasExp=Boolean(o?.provider||o?.model);const k=hasExp?(String(o?.provider??"openrouter")+"/"+String(o?.model??"liquid/d1.2")):"__default__";let m=_mc.get(k);if(m)return m;if(hasExp){m=typeof models.getModelOfType==="function"?await models.getModelOfType("classifier",o?.provider??"openrouter",o?.model??"liquid/d1.2"):undefined;}else if(typeof models.getAvailableOfType==="function"){const avail=await models.getAvailableOfType("classifier");if(Array.isArray(avail)&&avail.length===0)throw new Error(_s1Err);const list=Array.isArray(avail)?avail:[];const pref=list.find(x=>x&&x.provider==="openrouter"&&(x.id==="liquid/d1.2"||x.model==="liquid/d1.2"));if(pref){try{m=typeof models.getModelOfType==="function"?await models.getModelOfType("classifier","openrouter","liquid/d1.2"):undefined;}catch{}if(!m)m=pref;}else if(list.length>0){m=list[0];}}else if(typeof models.getModelOfType==="function"){m=await models.getModelOfType("classifier","openrouter","liquid/d1.2");}if(!m)throw new Error(_s1Err);_mc.set(k,m);return m;};` +
  `const _st=(s)=>typeof s==="string"?{text:s}:(s&&typeof s==="object"&&!Array.isArray(s)?s:{value:s});` +
  `const _bc=(c,def)=>Array.isArray(c)?{false:String(c[0]??""),true:String(c[1]??"")}:(c&&typeof c==="object"?c:def);` +
  `const _run=async(s,q,o)=>{const m=await _getM(o);const res=await models.classify(m,{state:_st(s),questions:{q}},{timeoutMs:o?.timeoutMs??10000,maxRetries:0});if(res?.stopReason!=="stop")throw new Error(res?.errorMessage||("s1 classify failed: "+String(res?.stopReason)));return res.answers?.q;};` +
  `const _s1={` +
  `async bool(s,instructions,o){try{const isStr=typeof s==="string";const inst=isStr?"Strictly evaluate \`text\`: "+String(instructions):instructions;const def=isStr?{true:"Yes: \`text\` directly and specifically satisfies the requirement",false:"No: \`text\` does NOT satisfy the requirement or is unrelated"}:{true:"Yes, satisfies the condition",false:"No, does not satisfy the condition"};const a=await _run(s,{type:"bool",instructions:inst,criteria:_bc(o?.criteria,def)},o);const p=Number(a?.probability??a?.noul??0);return{answer:typeof a?.answer==="boolean"?a.answer:p>=0.5,probability:p};}catch(e){if(o?.strict===true||o?.fallback===false||!_s1RecErr(e))throw e;return await _s1Local("bool",{state:s,instructions,opts:o});}},` +
  `async choice(s,instructions,criteria,o){try{const a=await _run(s,{type:"choice",instructions,criteria},o);return{choice:a?.choice,scores:a?.scores??a?.probabilities??{}};}catch(e){if(o?.strict===true||o?.fallback===false||!_s1RecErr(e))throw e;return await _s1Local("choice",{state:s,instructions,criteria,opts:o});}},` +
  `async score(s,instructions,criteria,o){try{const a=await _run(s,{type:"score",instructions,criteria},o);return{score:Number(a?.score??0)};}catch(e){if(o?.strict===true||o?.fallback===false||!_s1RecErr(e))throw e;return await _s1Local("score",{state:s,instructions,criteria,opts:o});}},` +
  `async filter(items,instructions,o){const list=Array.from(items??[]);if(!list.length)return[];try{const th=o?.threshold??0.5;const bs=Math.max(1,Math.min(24,Math.floor(o?.batchSize??24)));const m=await _getM(o);const scored=[];for(let off=0;off<list.length;off+=bs){const chunk=list.slice(off,off+bs);const state=Object.fromEntries(chunk.map((it,idx)=>["item_"+idx,typeof it==="string"?it:JSON.stringify(it)]));const questions=Object.fromEntries(chunk.map((_,idx)=>["q_"+idx,{type:"bool",instructions:"Evaluate \`item_"+idx+"\`: "+String(instructions),criteria:_bc(o?.criteria,{true:"\`item_"+idx+"\` clearly matches",false:"\`item_"+idx+"\` does NOT match or is unrelated"})}]));const res=await models.classify(m,{state,questions},{timeoutMs:o?.timeoutMs??15000,maxRetries:0});if(res?.stopReason!=="stop")throw new Error(res?.errorMessage||("s1 classify failed: "+String(res?.stopReason)));for(let idx=0;idx<chunk.length;idx++){const a=res.answers?.["q_"+idx];const p=Number(a?.probability??a?.noul??0);scored.push({item:chunk[idx],probability:p});}}return scored.filter(x=>x.probability>=th).sort((a,b)=>b.probability-a.probability).map(x=>x.item);}catch(e){if(o?.strict===true||o?.fallback===false||!_s1RecErr(e))throw e;return await _s1Local("filter",{items:list,instructions,opts:o});}},` +
  `async rank(items,rubric,oArg){const o=typeof oArg==="number"?{topK:oArg}:(oArg&&typeof oArg==="object"?oArg:undefined);const list=Array.from(items??[]);if(!list.length)return[];try{const bs=Math.max(1,Math.min(24,Math.floor(o?.batchSize??24)));const useScale=Array.isArray(o?.criteria)&&o.criteria.length>=2;const m=await _getM(o);const scored=[];for(let off=0;off<list.length;off+=bs){const chunk=list.slice(off,off+bs);const state=Object.fromEntries(chunk.map((it,idx)=>["item_"+idx,typeof it==="string"?it:JSON.stringify(it)]));const questions=Object.fromEntries(chunk.map((_,idx)=>["q_"+idx,useScale?{type:"score",instructions:"Evaluate \`item_"+idx+"\`: "+String(rubric),criteria:o.criteria.map(String)}:{type:"bool",instructions:"Evaluate \`item_"+idx+"\`: "+String(rubric),criteria:_bc(o?.criteria,{true:"\`item_"+idx+"\` strongly and specifically matches: "+String(rubric),false:"\`item_"+idx+"\` does NOT match or is unrelated"})}]));const res=await models.classify(m,{state,questions},{timeoutMs:o?.timeoutMs??15000,maxRetries:0});if(res?.stopReason!=="stop")throw new Error(res?.errorMessage||("s1 classify failed: "+String(res?.stopReason)));for(let idx=0;idx<chunk.length;idx++){const a=res.answers?.["q_"+idx];const sc=useScale?Number(a?.score??a?.probability??a?.noul??0):Number(a?.probability??a?.noul??a?.score??0);scored.push({item:chunk[idx],score:sc,index:off+idx});}}scored.sort((a,b)=>b.score-a.score||a.index-b.index);return o?.topK>0?scored.slice(0,Math.floor(o.topK)):scored;}catch(e){if(o?.strict===true||o?.fallback===false||!_s1RecErr(e))throw e;return await _s1Local("rank",{items:list,rubric,opts:o});}}` +
  `};globalThis.s1=_s1;}` +
  // survey.*
  `if(!globalThis.survey&&typeof tools!=="undefined"){` +
  `const _getTool=(k)=>{try{return k in tools&&typeof tools[k]==="function"?tools[k]:undefined;}catch{return undefined;}};` +
  `const _rt=async(op,args)=>{const _fn=_getTool("__jeito_rt");if(!_fn)throw new Error("Codemode helper '"+op+"' requires __jeito_rt (unavailable in this restricted subagent profile). Use direct tools (read/grep/bash) instead.");return await _fn({op,args:args??{}});};` +
  `const _ne=(r)=>Array.from(r?.entries??[]).map(e=>typeof e==="string"?e:String(e?.path??"")).filter(Boolean);` +
  `const _survey={` +
  `async code(targets){const list=(Array.isArray(targets)?targets:[targets]).map(t=>String(t??"").trim()).filter(Boolean);if(!list.length)return{targets:[],siblingTests:[]};const _fn=_getTool("find");const _findTests=_fn?_fn({patterns:["**/*.test.*","**/*.spec.*"],type:"file"}):_rt("nav.find",{patterns:["**/*.test.*","**/*.spec.*"],type:"file"});const[grepRes,testRes]=await Promise.all([Promise.all(list.map(target=>tools.grep({target,focus:["callers","callees","implementations","documentation"]}).then(result=>({target,result}),err=>({target,error:String(err?.message??err)})))),_findTests.catch(()=>({entries:[]}))]);const allTests=[...new Set(_ne(testRes))];const blob=grepRes.map(x=>typeof x.result==="string"?x.result:JSON.stringify(x.result??"")).join("\\n");const dirs=new Set();for(const m of blob.matchAll(/([A-Za-z0-9_.-]+(?:\\/[A-Za-z0-9_.-]+)+\\.[A-Za-z0-9]+)/g)){const parts=m[1].split("/");if(parts.length>=2)dirs.add(parts.slice(0,-1).join("/")+"/");if(parts.length>=3&&parts[parts.length-2]==="src")dirs.add(parts.slice(0,-2).join("/")+"/");}const stems=list.map(t=>t.split(/[.:/]/).pop().toLowerCase()).filter(s=>s.length>=3);const matched=allTests.filter(p=>{const lp=p.toLowerCase();for(const d of dirs){if(p.startsWith(d))return true;}return stems.some(s=>lp.includes(s));});return{targets:grepRes,siblingTests:matched.length?matched:allTests.slice(0,20)};},` +
  `async corpus(dir,rubric,o){if(!globalThis.s1)throw new Error("survey.corpus requires s1/models");const scope=String(dir||".");const maxFiles=Math.max(1,Math.floor(o?.maxFiles??30));const topK=Math.max(1,Math.floor(o?.topK??8));const win=Math.max(10,Math.floor(o?.windowLines??60));const _fn=_getTool("find");const found=_fn?await _fn({scope,patterns:["**/*.md","**/*.mdx","**/*.txt"],type:"file"}):await _rt("nav.find",{scope,patterns:["**/*.md","**/*.mdx","**/*.txt"],type:"file"});const files=[...new Set(_ne(found))].slice(0,maxFiles);if(!files.length)return[];const contents=await Promise.all(files.map(path=>globalThis.fs.read(path).then(text=>({path,text}),()=>({path,text:""}))));const chunks=[];for(const f of contents){if(!f.text)continue;const lines=f.text.split("\\n");for(let start=0;start<lines.length;start+=win){const end=Math.min(lines.length,start+win);const excerpt=lines.slice(start,end).join("\\n");if(!excerpt.trim())continue;chunks.push({path:f.path,range:f.path+":"+(start+1)+".."+end,excerpt});}}if(!chunks.length)return[];const ranked=await globalThis.s1.rank(chunks.map(c=>c.range+"\\n"+c.excerpt),rubric,o);return ranked.slice(0,topK).map(r=>{const c=chunks[r.index];return{path:c.path,range:c.range,score:r.score,excerpt:c.excerpt};});}` +
  `};globalThis.survey=_survey;}` +
  // __jeito_rt bridge helpers: spill.*, lib.*, code.*, docs.*, verify.*, graph.*, git.*, gh.*, tx.*, web.*, sh.* + Pipe<T> + fluent top-level verbs
  `if(typeof tools!=="undefined"){` +
  `const _getTool=(k)=>{try{return k in tools&&typeof tools[k]==="function"?tools[k]:undefined;}catch{return undefined;}};` +
  `const _rt=async(op,args)=>{const _fn=_getTool("__jeito_rt");if(!_fn)throw new Error("Codemode helper '"+op+"' requires __jeito_rt (unavailable in this restricted subagent profile). Use direct tools (read/grep/bash) instead.");const r=await _fn({op,args:args??{}});return r;};` +
  `const _guard=new Set(["then","toJSON","valueOf","constructor","__proto__"]);` +
  `const _hp=globalThis.__jeito_hp||(x=>x);` +
  `const _ae=globalThis.__jeito_ae||(x=>x);` +
  `if(!globalThis.spill){` +
  `const _armSpillTrunc=(v)=>{if(v&&typeof v==="object"&&v.__jeitoSpillTruncated===true){try{Object.defineProperty(v,Symbol.toPrimitive,{value(){const fp=v.field?"'"+v.field+"'":"'"+String(v.id||"ev")+"'";const kw=v.isString?"string":"value";const sz=Math.round(Number(v.totalBytes||0)/1024)+"KB";const sa=v.field&&v.isString?", '"+v.field+"'":"";throw new Error("Spilled "+kw+" "+fp+" is "+sz+" — use spill.slice('"+String(v.id||"")+"'"+sa+", 1, 80) or spill.search('"+String(v.id||"")+"', pat) instead of String(spill.get(...))");},enumerable:false,configurable:true});}catch{}}return v;};` +
  `globalThis.spill={` +
  `put(value,label){return _hp(_rt("spill.put",{value,label}));},` +
  `get(id,path,opts){const p=typeof path==="object"&&path!==null?{id,opts:path}:{id,path,...(opts&&typeof opts==="object"?{opts}:{})};return _hp(_rt("spill.get",p).then(r=>{if(r&&r.ok===false)throw new Error(r.error||"spill.get failed");return _armSpillTrunc(r?.value);}));},` +
  `slice(id,startLine=1,endLine,fieldEndLine){return _hp(_rt("spill.slice",{id,startLine,...(endLine!==undefined?{endLine}:{}),...(fieldEndLine!==undefined?{fieldEndLine}:{})}).then(r=>{if(r&&r.ok===false)throw new Error(r.error||"spill.slice failed");return r;}));},` +
  `search(a,b,c){if(typeof b!=="string"){return _hp(_rt("frames.search",{pattern:String(a??""),opts:b&&typeof b==="object"?b:{}}).then(r=>{if(r&&r.ok===false)throw new Error(r.error||"frames.search failed");return r;}));}return _hp(_rt("spill.search",{id:a,pattern:b,opts:c}).then(r=>{if(r&&r.ok===false)throw new Error(r.error||"spill.search failed");return r;}));},` +
  `rank(id,rubric,opts){return _hp((async()=>{if(!globalThis.s1)throw new Error("spill.rank requires s1/models");const r=await _rt("spill.rank",{id,rubric,opts});if(r&&r.ok===false)throw new Error(r.error||"spill.rank failed");const items=Array.from(r?.items??[]);if(!items.length)return[];const ranked=await globalThis.s1.rank(items.map(it=>it.label+"\\n"+it.text),rubric,opts);return ranked.map(x=>({label:items[x.index].label,item:items[x.index].value??items[x.index].text,score:x.score,index:x.index}));})());},` +
  `bundle(a,b,c){return _hp((async()=>{const p=Array.isArray(a)?{handles:a,opts:b&&typeof b==="object"?b:{}}:{header:String(a??""),handles:Array.isArray(b)?b:[],opts:c&&typeof c==="object"?c:{}};const r=await _rt("spill.bundle",p);if(r&&r.ok===false)throw new Error(r.error||"spill.bundle failed");return typeof r?.text==="string"?r.text:r;})());},` +
  `diff(a,b,opts){return _hp(_rt("spill.diff",{idA:String(a??""),idB:String(b??""),opts:opts&&typeof opts==="object"?opts:{}}).then(r=>{if(r&&r.ok===false)throw new Error(r.error||"spill.diff failed");return r;}));},` +
  `list(){return _hp(_rt("spill.list",{}));},` +
  `pipe(selector,destPath,opts={}){return _hp(_rt("frames.pipe",{selector,destPath:String(destPath??""),...(opts&&typeof opts==="object"?opts:{})}).then(r=>{if(r&&r.ok===false)throw new Error(r.error||"spill.pipe failed");return r;}));}` +
  `};}` +
  `if(!globalThis.frames){globalThis.frames={get(id,path,opts){return globalThis.spill.get(id,path,opts);},slice(id,startLine=1,endLine,fieldEndLine){return globalThis.spill.slice(id,startLine,endLine,fieldEndLine);},search(a,b,c){return globalThis.spill.search(a,b,c);},rank(id,rubric,opts){return globalThis.spill.rank(id,rubric,opts);},bundle(a,b,c){return globalThis.spill.bundle(a,b,c);},diff(a,b,opts){return globalThis.spill.diff(a,b,opts);},list(){return globalThis.spill.list();},pipe(selector,destPath,opts={}){return globalThis.spill.pipe(selector,destPath,opts);},pin(summary,opts={}){return _hp(_rt("frames.pin",{summary:String(summary??""),opts:opts&&typeof opts==="object"?opts:{}}).then(r=>{if(r&&r.ok===false)throw new Error(r.error||"frames.pin failed");return r;}));},pins(opts={}){return _hp(_rt("frames.pins",{opts:opts&&typeof opts==="object"?opts:{}}).then(r=>{if(r&&r.ok===false)throw new Error(r.error||"frames.pins failed");return r;}));},last(toolName,path){return _hp(_rt("frames.last",{...(toolName!==undefined&&toolName!==null&&String(toolName).trim()?{tool:String(toolName).trim()}:{}),...(path!==undefined?{path}:{})}).then(r=>{if(r&&r.ok===false)throw new Error(r.error||"frames.last failed");return r?.value;}));}};}` +
  `if(!globalThis.lib){` +
  `const _lc=new Map();` +
  `const _compile=(src)=>{if(typeof src!=="string"||!src.trim())throw new Error("Invalid lib lens source");const fn=new Function("tools","read","grep","find","ls","refs","diff","sh","batch","docs_search","graph","git","gh","docs","code","verify","s1","spill","fs","lib","tx","web","models","store","load","pack","all","data","return ("+src+")")(tools,globalThis.read,globalThis.grep,globalThis.find,globalThis.ls,globalThis.refs,globalThis.diff,globalThis.sh,globalThis.batch,globalThis.docs_search,globalThis.graph,globalThis.git,globalThis.gh,globalThis.docs,globalThis.code,globalThis.verify,globalThis.s1,globalThis.spill,globalThis.fs,globalThis.lib,globalThis.tx,globalThis.web,typeof models!=="undefined"?models:undefined,globalThis.store,globalThis.load,globalThis.pack,globalThis.all,globalThis.data);if(typeof fn!=="function")throw new Error("Invalid lib lens source: must evaluate to a function");return fn;};` +
  `const _libBase={` +
  `async save(name,fnOrSource,doc="",opts={}){const source=typeof fnOrSource==="function"?fnOrSource.toString():String(fnOrSource);const res=await _rt("lib.save",{name,source,doc,scope:opts?.scope??"session"});if(res&&res.ok===false)throw new Error(res.error||"lib.save failed");_lc.delete(name);return res;},` +
  `async call(name,...args){let fn=_lc.get(name);if(!fn){const r=await _rt("lib.inspect",{name});if(!r||r.ok===false||!r.lens?.source)throw new Error(r?.error||("Unknown lib lens: "+name));fn=_compile(r.lens.source);_lc.set(name,fn);}return await fn(...args);},` +
  `async list(){return await _rt("lib.list",{});},` +
  `async inspect(name,opts={}){return await _rt("lib.inspect",{name,scope:opts?.scope});},` +
  `async remove(name,opts={}){_lc.delete(name);const res=await _rt("lib.remove",{name,scope:opts?.scope});if(res&&res.ok===false)throw new Error(res.error||"lib.remove failed");return res;}` +
  `};` +
  `globalThis.lib=new Proxy(_libBase,{get(target,prop){if(typeof prop==="symbol"||_guard.has(prop))return undefined;if(Object.prototype.hasOwnProperty.call(target,prop))return target[prop];return(...args)=>target.call(String(prop),...args);}});}` +
  `const _mkBridgeNs=(ns,methods=[])=>{const _mkFn=(m)=>async(a,b,c)=>{const opt=c&&typeof c==="object"&&!Array.isArray(c)?c:(b&&typeof b==="object"&&!Array.isArray(b)?b:{});const payload=ns==="graph"&&m==="bridge"&&typeof a==="string"&&typeof b==="string"?{from:a,to:b,...opt}:ns==="graph"&&typeof a==="string"?{target:a,path:a,...opt}:ns==="code"&&m==="slice"&&typeof a==="string"?{spec:a,...opt}:ns==="docs"&&m==="matrix"&&typeof a==="string"?{query:a,...opt}:ns==="docs"&&m==="matrix"&&Array.isArray(a)?{questions:a,...opt}:ns==="docs"&&(m==="frontmatter"||m==="links")&&typeof a==="string"?{path:a,...opt}:ns==="verify"&&m==="test"&&typeof a==="string"?{command:a,...opt}:ns==="verify"&&m==="claims"&&Array.isArray(a)?{claims:a,...opt}:ns==="verify"&&m==="claims"&&typeof a==="string"?{claims:[a],...opt}:ns==="verify"&&(m==="lsp"||m==="testAudit")&&Array.isArray(a)?{paths:a,...opt}:ns==="verify"&&(m==="lsp"||m==="testAudit")&&typeof a==="string"?{paths:[a],...opt}:ns==="verify"&&m==="failBeforeFix"&&typeof a==="string"&&typeof b==="string"?{testPath:a,command:b,...opt}:ns==="verify"&&m==="failBeforeFix"&&typeof a==="string"?{command:a,...opt}:ns==="verify"&&m==="diffSemantics"&&typeof a==="string"?{target:a,path:a,...opt}:a&&typeof a==="object"&&!Array.isArray(a)?(b===undefined?a:{...a,...opt}):a===undefined?{}:{arg0:a,arg1:b};return await _rt(ns+"."+m,payload);};const base={};for(const m of methods)base[m]=_mkFn(m);return new Proxy(base,{get(t,prop){if(typeof prop==="symbol"||_guard.has(prop))return undefined;if(Object.prototype.hasOwnProperty.call(t,prop))return t[prop];return _mkFn(String(prop));}});};` +
  `if(!globalThis.code)globalThis.code=_mkBridgeNs("code",["slice"]);` +
  `if(!globalThis.docs)globalThis.docs=_mkBridgeNs("docs",["matrix","frontmatter","links"]);` +
  `if(!globalThis.verify){const _vNs=_mkBridgeNs("verify",["test","claims","lsp","testAudit","failBeforeFix","closeout","diffSemantics","perturb"]);globalThis.verify=new Proxy(_vNs,{get(t,prop){if(prop==="race")return async(cmdOrFn,opts={})=>{const o=opts&&typeof opts==="object"?opts:{};const rawBase=typeof cmdOrFn==="function"?{fn:cmdOrFn.toString()}:typeof cmdOrFn==="string"?{cmd:cmdOrFn,command:cmdOrFn}:(cmdOrFn&&typeof cmdOrFn==="object"?{...cmdOrFn}:{});const base={...rawBase,...(typeof rawBase.setup==="function"?{setup:rawBase.setup.toString()}:{}),...(typeof rawBase.actor==="function"?{actor:rawBase.actor.toString()}:{}),...(typeof rawBase.invariant==="function"?{invariant:rawBase.invariant.toString()}:{})};const sched={actors:o.actors??base.actors??4,schedules:o.schedules??base.schedules??8,stallThresholdMs:o.stallThresholdMs??base.stallThresholdMs??100,...(o.actorTimeoutMs!==undefined||base.actorTimeoutMs!==undefined?{actorTimeoutMs:o.actorTimeoutMs??base.actorTimeoutMs}:{}),...(o.schedule&&typeof o.schedule==="object"?o.schedule:{})};return await _rt("verify.test",{...base,...o,schedule:sched});};return t[prop];}});}` +
  `if(!globalThis.graph)globalThis.graph=_mkBridgeNs("graph",["imports","callers","docs","bridge","coupled"]);` +
  `if(!globalThis.refactor){const _ren=async(a,b,c,d)=>{let p;if(a&&typeof a==="object"&&!Array.isArray(a)){p={...a};}else{const raw=String(a??"");const lm=/^(.+):(\\d+)$/.exec(raw);const sm=/^(.+)::([A-Za-z_$][\\w$]*)$/.exec(raw)||/^(.+?\\.[A-Za-z0-9]+):([A-Za-z_$][\\w$.]*)$/.exec(raw);if(lm){p={path:lm[1],line:Number(lm[2]),newName:String(b??""),...(c&&typeof c==="object"?c:{})};}else if(sm){p={path:sm[1],symbol:sm[2],newName:String(b??""),...(c&&typeof c==="object"?c:{})};}else{p={path:raw,line:Number(b??0),newName:String(c??""),...(d&&typeof d==="object"?d:{})};}}return await _rt("refactor.renameSymbol",p);};const _mv=async(a,b,c)=>{const p=a&&typeof a==="object"&&!Array.isArray(a)?{...a}:{from:String(a??""),to:String(b??""),...(c&&typeof c==="object"?c:{})};return await _rt("refactor.moveFile",p);};const _ex=async(a,b,c)=>{const p=a&&typeof a==="object"&&!Array.isArray(a)?{...a}:{from:String(a??""),to:String(b??""),...(c&&typeof c==="object"?c:{})};return await _rt("refactor.extract",p);};globalThis.refactor={rename:_ren,renameSymbol:_ren,moveFile:_mv,extract:_ex};}` +
  `if(!globalThis.world)globalThis.world=_mkBridgeNs("world",["fork","run","cleanup","shootout","probeTest","trim"]);` +
  `if(!globalThis.git){` +
  `globalThis.git={` +
  `async status(scope){const r=await _rt("git_query",{action:"status",...(typeof scope==="string"?{scope}:scope&&typeof scope==="object"?scope:{})});if(r&&r.ok===false)throw new Error(r.error||"git.status failed");return r;},` +
  `async diff(opts={}){const o=typeof opts==="string"?{path:opts}:opts&&typeof opts==="object"?opts:{};const r=await _rt("git_query",{action:"diff",...o});if(r&&r.ok===false)throw new Error(r.error||"git.diff failed");return r;},` +
  `async log(opts={}){const r=await _rt("git_query",{action:"log",...(typeof opts==="number"?{limit:opts}:opts&&typeof opts==="object"?opts:{})});if(r&&r.ok===false)throw new Error(r.error||"git.log failed");return r;},` +
  `async show(rev,opts={}){const r=await _rt("git_query",{action:"show",rev:String(rev??"HEAD"),...(opts&&typeof opts==="object"?opts:{})});if(r&&r.ok===false)throw new Error(r.error||"git.show failed");return r;},` +
  `async blame(path,startLine,endLine){const o=startLine&&typeof startLine==="object"?startLine:{...(startLine!==undefined?{startLine}:{}),...(endLine!==undefined?{endLine}:{})};const r=await _rt("git_query",{action:"blame",path:String(path??""),...o});if(r&&r.ok===false)throw new Error(r.error||"git.blame failed");return r;},` +
  `async mergeBase(a="HEAD",b){const o=a&&typeof a==="object"?a:{a,...(b!==undefined?{b}:{})};const r=await _rt("git_query",{action:"mergebase",...o});if(r&&r.ok===false)throw new Error(r.error||"git.mergeBase failed");return r;},` +
  `async rangeDiff(a,b,c){const o=a&&typeof a==="object"?a:{a,b,...(c!==undefined?{c}:{})};const r=await _rt("git_query",{action:"rangediff",...o});if(r&&r.ok===false)throw new Error(r.error||"git.rangeDiff failed");return r;},` +
  `async stack(){const r=await _rt("git_query",{action:"stack"});if(r&&r.ok===false)throw new Error(r.error||"git.stack failed");return r;},` +
  `async resolveConflict(pathOrOpts,opts={}){const p=pathOrOpts&&typeof pathOrOpts==="object"&&!Array.isArray(pathOrOpts)?{...pathOrOpts}:{...(pathOrOpts!==undefined?{path:String(pathOrOpts)}:{}),...(opts&&typeof opts==="object"?opts:{})};return await _rt("git.resolveConflict",p);}` +
  `};}` +
  `if(!globalThis.gh){` +
  `globalThis.gh={` +
  `async pr(num){const o=num&&typeof num==="object"?num:{...(num!==undefined?{num}:{})};const r=await _rt("gh_query",{action:"pr",...o});if(r&&r.ok===false)throw new Error(r.error||"gh.pr failed");return r;},` +
  `async checks(num){const o=num&&typeof num==="object"?num:{...(num!==undefined?{num}:{})};const r=await _rt("gh_query",{action:"checks",...o});if(r&&r.ok===false)throw new Error(r.error||"gh.checks failed");return r;},` +
  `async reviewThreads(num,opts){const o=num&&typeof num==="object"?num:{...(num!==undefined?{num}:{}),...(opts&&typeof opts==="object"?opts:{})};const r=await _rt("gh_query",{action:"reviewthreads",...o});if(r&&r.ok===false)throw new Error(r.error||"gh.reviewThreads failed");return r;}` +
  `};}` +
  `if(!globalThis.tx){` +
  `const _shCollect=async(spec,opts={})=>{if(typeof spec==="function"){const ops=[];const s={async read(p){return await tools.read({path:p});},async edit(arg){ops.push({kind:"edit",arg});return{ok:true,virtual:true};},async write(path,content,overwrite=true){ops.push({kind:"write",path,content,overwrite});return{ok:true,virtual:true};}};await spec(s);return{ops,...opts};}if(typeof spec==="string")return{input:spec,patch:spec,...opts};return spec&&typeof spec==="object"?{...spec,...opts}:{...opts};};` +
  `const _txRun=async(fn)=>{const b=await _rt("tx.begin",{});if(!b||b.ok===false||!b.txId)throw new Error(b?.error||"tx.begin failed");const txId=b.txId;const cap=async(p)=>{const c=await _rt("tx.capture",{txId,path:p});if(c&&c.ok===false)throw new Error(c.error||"tx.capture failed");};const rec=async(p)=>{const r=await _rt("tx.capture",{txId,path:p,phase:"after"});if(r&&r.ok===false)throw new Error(r.error||"tx.capture(after) failed");};const t={async read(p){return await tools.read({path:p});},async edit(arg){let payload;if(typeof arg==="string"){payload={input:arg};}else if(arg&&typeof arg==="object"){const n=await _rt("tx.normalizeEdit",arg);if(!n||n.ok===false||!n.normalized||typeof n.normalized.input!=="string")throw new Error(n?.error||"tx.edit failed to normalize edit");payload=n.normalized;}else{throw new Error("tx.edit expects a patch string or structured edit object");}const paths=[],seen=new Set();for(const m of String(payload.input).matchAll(/^\\[([^\\]#\\r\\n]+)#[^\\]]+\\]/gm)){if(m[1]){const p=m[1].trim();if(!seen.has(p)){seen.add(p);paths.push(p);await cap(p);}}}const r=await tools.edit(payload);for(const p of paths)await rec(p);return r;},async write(path,content,overwrite=true){await cap(path);const r=await tools.write({path,content,overwrite});await rec(path);return r;}};try{const res=await fn(t);const cm=await _rt("tx.commit",{txId});if(cm&&cm.ok===false)throw new Error(cm.error||"tx.commit failed");return res;}catch(err){const rbErrors=[];try{const rb=await _rt("tx.rollback",{txId});if(rb&&rb.ok===false){if(Array.isArray(rb.rollbackErrors)&&rb.rollbackErrors.length)rbErrors.push(...rb.rollbackErrors);else rbErrors.push(rb.error||"tx.rollback failed");}}catch(re){rbErrors.push(re?.message||String(re));}if(rbErrors.length){const base=err instanceof Error?err.message:String(err);const combined=new Error(base+" (rollback errors: "+rbErrors.join("; ")+")");combined.cause=err;combined.rollbackErrors=rbErrors;throw combined;}throw err;}};` +
  `const _txFn=(fn)=>_txRun(fn);_txFn.transaction=_txRun;` +
  `_txFn.shadow=async(fnOrPatch,opts={})=>await _rt("shadow.simulate",await _shCollect(fnOrPatch,opts));` +
  `_txFn.fork=async(plansObj,opts={})=>{const plans={};for(const[name,spec]of Object.entries(plansObj??{})){plans[name]=await _shCollect(spec);}const testCmd=typeof opts?.test==="string"&&opts.test.trim()?opts.test.trim():(typeof opts?.testCmd==="string"&&opts.testCmd.trim()?opts.testCmd.trim():"");const _fwd=(res)=>{if(res&&res.image&&typeof res.image==="object"&&res.image.type==="image"&&typeof res.image.data==="string"&&typeof image==="function"){try{image(res.image);const imgPath=res.pngPath||res.stripPath||res.compositePath||res.screenshotPath;return{...res,image:{forwarded:true,mimeType:res.image.mimeType,...(imgPath?{path:imgPath}:{})}};}catch{}}return res;};if(opts?.preview){return _fwd(await _rt("world.forkPreview",{plans,preview:opts.preview,...(opts.cwd?{cwd:opts.cwd}:{})}));}if(testCmd){const out=await _rt("world.shootout",{plans,testCmd,...(opts.timeoutMs!==undefined?{timeoutMs:opts.timeoutMs}:{}),...(opts.runMutants!==undefined?{runMutants:opts.runMutants}:{}),...(opts.keepWorlds!==undefined?{keepWorlds:opts.keepWorlds}:{}),...(opts.cwd?{cwd:opts.cwd}:{})});if(opts?.discriminate){const disc=await _rt("world.discriminate",{plans,discriminate:opts.discriminate,...(opts.scenarios?{scenarios:opts.scenarios}:{}),...(opts.cwd?{cwd:opts.cwd}:{})});return{...out,discrimination:disc};}return out;}if(opts?.discriminate){return await _rt("world.discriminate",{plans,discriminate:opts.discriminate,...(opts.scenarios?{scenarios:opts.scenarios}:{}),...(opts.cwd?{cwd:opts.cwd}:{})});}return await _rt("shadow.fork",{plans,...opts});};` +
  `_txFn.trim=async(opts={})=>{const p=typeof opts==="string"?{testCmd:opts}:(opts&&typeof opts==="object"?{...opts,...(typeof opts.test==="string"&&!opts.testCmd?{testCmd:opts.test}:{})}:{});return await _rt("world.trim",p);};` +
  `_txFn.commitShadow=async(shadowId,opts={})=>await _rt("shadow.commit",{shadowId:String(shadowId??""),...opts});` +
  `globalThis.tx=_txFn;}` +
  `if(!globalThis.probe){const _serProbe=(inp)=>{if(inp&&typeof inp==="object"&&!Array.isArray(inp)){const c={...inp};if(typeof c.gen==="function")c.gen=c.gen.toString();if(typeof c.expect==="function")c.expect=c.expect.toString();return c;}return inp;};const _pFn=(spec,...rest)=>_hp(_rt("probe.eval",{spec:String(spec??""),rest:rest.map((x,i)=>i===0?_serProbe(x):x)}));_pFn.test=async(codeOrOpts,opts={})=>{const p=codeOrOpts&&typeof codeOrOpts==="object"?codeOrOpts:{code:String(codeOrOpts??""),...(opts&&typeof opts==="object"?opts:{})};return await _rt("probe.test",p);};_pFn.edit=async(id,patch,runOpts)=>await _rt("probe.edit",{id:String(id??"last"),patch,...(runOpts!==undefined?{runOpts}:{})});_pFn.promote=async(a,b,c)=>{if(typeof a==="string"&&(b===undefined||(b&&typeof b==="object"&&!Array.isArray(b)))){return await _rt("probe.promote",{id:"last",destPath:a,...(b&&typeof b==="object"?b:{})});}return await _rt("probe.promote",{id:String(a??"last"),destPath:String(b??""),...(c&&typeof c==="object"?c:{})});};_pFn.why=async(input,opts={})=>{const p=typeof input==="string"?{cmd:input,...(opts&&typeof opts==="object"?opts:{})}:{...(input&&typeof input==="object"?input:{}),...(opts&&typeof opts==="object"?opts:{})};if(typeof p.target==="function")p.target=p.target.toString();return await _rt("probe.why",p);};_pFn.matrix=async(target,factors,opts={})=>{const p=(target&&typeof target==="object"&&!Array.isArray(target)&&factors===undefined)?{...target}:{target,factors,...(opts&&typeof opts==="object"?opts:{})};if(typeof p.target==="function")p.target=p.target.toString();if(typeof p.mapArgs==="function")p.mapArgs=p.mapArgs.toString();if(typeof p.check==="function")p.check=p.check.toString();return await _rt("probe.matrix",p);};_pFn.fuzz=async(target,arbitraries,opts={})=>{const p=(target&&typeof target==="object"&&!Array.isArray(target)&&arbitraries===undefined)?{...target}:{target,...(arbitraries!==undefined?{arbitraries}:{}),...(opts&&typeof opts==="object"?opts:{})};if(typeof p.target==="function")p.target=p.target.toString();if(typeof p.check==="function")p.check=p.check.toString();return await _rt("probe.fuzz",p);};_pFn.save=async(name,fnOrSource,opts={})=>await _rt("probe.save",{name,source:typeof fnOrSource==="function"?fnOrSource.toString():String(fnOrSource??""),...(opts&&typeof opts==="object"?opts:{})});_pFn.list=async()=>await _rt("probe.list",{});_pFn.remove=async(name)=>await _rt("probe.remove",{name});_pFn.runAll=async(opts={})=>await _rt("probe.runSaved",opts&&typeof opts==="object"?opts:{});_pFn.diff=async(target,opts={})=>await _rt("probe.diff",typeof target==="string"?{target,...(opts&&typeof opts==="object"?opts:{})}:(target&&typeof target==="object"?target:{}));_pFn.xray=async(t,a,o={})=>{const _nx=(x,y,z)=>{if(typeof x==="function"||typeof x==="string"){const target=typeof x==="function"?x.toString():x;const ex=z&&typeof z==="object"?z:{};if(Array.isArray(y))return{target,args:y,...ex};if(y&&typeof y==="object"){if(y.cases&&typeof y.cases==="object")return{target,...y,...ex};const ks=Object.keys(y);const known=new Set(["file","line","at","runCmd","cmd","target","args","capture","do","cwd","timeoutMs","env","cases","compareWith","labelA","labelB"]);if(!ks.some((k)=>known.has(k))&&ks.length>=2&&ks.every((k)=>Array.isArray(y[k])))return{target,cases:y,...ex};if(ks.some((k)=>known.has(k)))return{target,...y,...ex};return{target,args:[y],...ex};}return y!==undefined?{target,args:[y],...ex}:{target,args:[],...ex};}const r=x&&typeof x==="object"?{...x}:{};if(typeof r.target==="function")r.target=r.target.toString();return r;};return await _rt("probe.xray",_nx(t,a,o));};globalThis.probe=_pFn;}` +
  `if(!globalThis.ego){const _egoFwd=(res)=>{if(res&&res.image&&typeof res.image==="object"&&res.image.type==="image"&&typeof res.image.data==="string"&&typeof image==="function"){try{image(res.image);const imgPath=res.pngPath||res.stripPath||res.compositePath||res.screenshotPath;return{...res,image:{forwarded:true,mimeType:res.image.mimeType,...(imgPath?{path:imgPath}:{})}};}catch{}}return res;};const _egoBl=(urlOrOpts,opts={})=>{const p=typeof urlOrOpts==="string"?{url:urlOrOpts,...(opts&&typeof opts==="object"?opts:{})}:{...(urlOrOpts&&typeof urlOrOpts==="object"?urlOrOpts:{}),...(opts&&typeof opts==="object"?opts:{})};return p;};globalThis.ego={async run(jsBody,opts={}){const isFn=typeof jsBody==="function";const code=isFn?Function.prototype.toString.call(jsBody):String(jsBody??"");return _egoFwd(await _rt("ego.run",{code,...(isFn?{isFn:true}:{}),...(opts&&typeof opts==="object"?opts:{})}));},async xray(opts={}){return _egoFwd(await _rt("ego.xray",opts&&typeof opts==="object"?opts:{}));},async captureStrip(opts={}){return _egoFwd(await _rt("ego.captureStrip",opts&&typeof opts==="object"?opts:{}));},async visualDiff(opts={}){return _egoFwd(await _rt("ego.visualDiff",opts&&typeof opts==="object"?opts:{}));},async compare(spec={}){return _egoFwd(await _rt("ego.compare",spec&&typeof spec==="object"?spec:{}));},async snapshot(opts={}){return await _rt("ego.snapshot",opts&&typeof opts==="object"?opts:{});},async act(ref,action,opts={}){const p=ref&&typeof ref==="object"&&!Array.isArray(ref)?{...ref}:{ref:String(ref??""),action,...(opts&&typeof opts==="object"?opts:{})};return _egoFwd(await _rt("ego.act",p));},async inspect(opts={}){const p=typeof opts==="string"?{url:opts}:(opts&&typeof opts==="object"?opts:{});return await _rt("ego.inspect",p);},async actSequence(steps,opts={}){const p=Array.isArray(steps)?{steps,...(opts&&typeof opts==="object"?opts:{})}:{...(steps&&typeof steps==="object"?steps:{}),...(opts&&typeof opts==="object"?opts:{})};return await _rt("ego.actSequence",p);},async baselineLock(urlOrOpts,opts={}){return _egoFwd(await _rt("ego.baselineLock",_egoBl(urlOrOpts,opts)));},async lockBaseline(urlOrOpts,opts={}){return _egoFwd(await _rt("ego.lockBaseline",_egoBl(urlOrOpts,opts)));},async state(){return await _rt("ego.state",{});},async reset(){return await _rt("ego.reset",{});},async available(){return await _rt("ego.available",{});},${buildEgoTabMethodSource("_rt", "_egoFwd")},${buildEgoSpaceMethodSource("_rt", "_egoFwd")}};if(!globalThis.visual){globalThis.visual={async compare(spec={}){return _egoFwd(await _rt("visual.compare",spec&&typeof spec==="object"?spec:{}));}};}}` +
  `if(!globalThis.sessions){globalThis.sessions={async list(opts={}){return await _rt("sessions.list",opts&&typeof opts==="object"?opts:{});},async live(opts={}){return await _rt("sessions.live",opts&&typeof opts==="object"?opts:{});},async digest(target,opts={}){return await _rt("sessions.digest",{target:String(target??""),...(opts&&typeof opts==="object"?opts:{})});},async errors(target,opts={}){return await _rt("sessions.errors",{target:String(target??""),...(opts&&typeof opts==="object"?opts:{})});},async turns(target,opts={}){return await _rt("sessions.turns",{target:String(target??""),...(opts&&typeof opts==="object"?opts:{})});},async peek(target,opts={}){return await _rt("sessions.peek",{target:String(target??""),...(opts&&typeof opts==="object"?opts:{})});},async xray(target,opts={}){return await _rt("sessions.xray",{target:String(target??""),...(opts&&typeof opts==="object"?opts:{})});}};}` +
  `if(!globalThis.delta){const _do=(o)=>{if(!o||typeof o!=="object")return{};const{env:_e,binPath:_b,...r}=o;return r;};globalThis.delta={async status(opts={}){return await _rt("delta.status",_do(opts));},async blame(path,opts={}){return await _rt("delta.blame",{..._do(opts),path:String(path??"")});},async notes(path,opts={}){return await _rt("delta.notes",{..._do(opts),path:String(path??"")});},async noteAdd(path,opts={}){return await _rt("delta.noteAdd",{..._do(opts),path:String(path??"")});},async why(path,opts={}){return await _rt("delta.why",{..._do(opts),path:String(path??"")});},async search(query="",opts={}){return await _rt("delta.search",{..._do(opts),query:String(query??"")});},async show(thread,opts={}){return await _rt("delta.show",{..._do(opts),thread});},async tree(thread,opts={}){return await _rt("delta.tree",{..._do(opts),...(thread!==undefined?{thread}:{})});},async send(thread,message,opts={}){return await _rt("delta.send",{..._do(opts),thread:String(thread??""),message:String(message??"")});},async fork(opts={}){return await _rt("delta.fork",_do(opts));},async merge(child,opts={}){return await _rt("delta.merge",{..._do(opts),child:String(child??"")});},async aliasCommit(newRev,oldRev,opts={}){return await _rt("delta.aliasCommit",{..._do(opts),newRev:String(newRev??""),oldRev:String(oldRev??"")});}};}` +
  `if(!globalThis.intent){const _iw=(t,o={})=>{const ex=o&&typeof o==="object"?o:{};if(typeof t==="string"){const s=t.trim();const i=s.indexOf("::");if(i>0)return{path:s.slice(0,i).trim(),symbol:s.slice(i+2).trim(),...ex};if(!/\\s/.test(s)&&!/^[a-zA-Z]+:\\/\\//.test(s)){const cm=/^(.+?\\.[A-Za-z0-9]{1,8}|[^:\\s]*\\/[^:\\s]+):([A-Za-z_$][A-Za-z0-9_$.#]*|\\d+(?:[-.]\\.?\\d+)?)$/.exec(s);if(cm)return{path:cm[1].trim(),symbol:cm[2].trim(),...ex};if(s.includes("/")||/\\.[A-Za-z0-9]{1,8}$/.test(s))return{path:s,...ex};}return{query:s,...ex};}return t&&typeof t==="object"?{...t,...ex}:{...ex};};const _ie=(e,o={})=>{const ex=o&&typeof o==="object"?o:{};return typeof e==="string"?{text:e,...ex}:(e&&typeof e==="object"?{...e,...ex}:{...ex});};const _is=(q,o={})=>typeof q==="string"?{question:q,...(o&&typeof o==="object"?o:{})}:(q&&typeof q==="object"?q:{});const _ip=(a,b)=>a&&typeof a==="object"?a:(typeof a==="string"&&typeof b==="string"?{id:a,challenge:b}:{challenge:String(a??"")});const _ipin=(a,o={})=>typeof a==="string"?{outcome:a,...(o&&typeof o==="object"?o:{})}:(a&&typeof a==="object"?a:{});globalThis.intent={async why(target,opts={}){return await _rt("intent.why",_iw(target,opts));},async record(entry,opts={}){return await _rt("intent.record",_ie(entry,opts));},async assumption(entry,opts={}){return await _rt("intent.assumption",_ie(entry,opts));},async spar(q,opts={}){return await _rt("intent.spar",_is(q,opts));},async poke(a,b){return await _rt("intent.poke",_ip(a,b));},async collide(a,b){return await _rt("intent.collide",_ip(a,b));},async reaudit(o={}){return await _rt("intent.reaudit",typeof o==="string"?{builtSummary:o}:(o&&typeof o==="object"?o:{}));},async spine(){return await _rt("intent.spine",{});},async current(){return await _rt("intent.current",{});},async pin(a,opts={}){return await _rt("intent.pin",_ipin(a,opts));},async tree(a,opts={}){const p=typeof a==="string"?{soul:a,...(opts&&typeof opts==="object"?opts:{})}:(a&&typeof a==="object"?a:{});return await _rt("intent.tree",p);},async subgoal(a,opts={}){const p=typeof a==="string"?{id:a,...(opts&&typeof opts==="object"?opts:{})}:(a&&typeof a==="object"?a:{});return await _rt("intent.subgoal",p);},async disagree(a,opts={}){const p=typeof a==="string"?{topic:a,...(opts&&typeof opts==="object"?opts:{})}:(a&&typeof a==="object"?a:{});return await _rt("intent.disagree",p);},async bet(a,opts={}){const p=typeof a==="string"?{bet:a,...(opts&&typeof opts==="object"?opts:{})}:(a&&typeof a==="object"?a:{});return await _rt("intent.bet",p);}};}if(!globalThis.council)globalThis.council=globalThis.intent;` +
  `if(!globalThis.team){globalThis.team={async roster(){return await _rt("team.roster",{});},async markFailure(z){return await _rt("team.markFailure",typeof z==="string"?{target:z}:(z&&typeof z==="object"?z:{}));},async evict(z){return await _rt("team.evict",typeof z==="string"?{target:z}:(z&&typeof z==="object"?z:{}));},async assign(opts={}){const plan=await _rt("team.prepareAssignment",opts);if(!plan||plan.ok===false)return plan;if(plan.mode==="send_persistent"&&typeof tools?.subagent_send==="function"){return{...plan,dispatched:await tools.subagent_send({name:plan.name,message:plan.message,...(Array.isArray(opts.attach)?{attach:opts.attach}:{})})};}if(plan.mode==="resume_session"&&plan.sessionPath&&typeof tools?.subagent_resume==="function"){return{...plan,dispatched:await tools.subagent_resume({sessionPath:plan.sessionPath,name:plan.name,message:plan.message,...(Array.isArray(opts.attach)?{attach:opts.attach}:{})})};}if(typeof tools?.subagent==="function"){return{...plan,dispatched:await tools.subagent({name:plan.name,zone:plan.zone,task:plan.task,...(opts.model?{model:opts.model}:{}),...(opts.thinking?{thinking:opts.thinking}:{}),...(opts.tools?{tools:opts.tools}:{}),...(opts.delivery?{delivery:opts.delivery}:{}),...(Array.isArray(opts.attach)?{attach:opts.attach}:{})})};}return plan;}};}` +
  `if(!globalThis.web)globalThis.web={async search(query,opts={}){return await tools.web_search({query,...opts});},async fetch(urls,opts={}){return await tools.web_fetch({urls:Array.isArray(urls)?urls:[urls],...opts});}};` +
  buildLabClientJsSnippet() +
  // Fluent Thenable Pipe<T> & Zero-Ceremony Top-Level Verbs (read/grep/find/ls/refs/diff/sh/batch)
  `const _pMap=async(xs,fn,lim=8)=>{const arr=Array.from(xs??[]);if(!arr.length)return[];const out=new Array(arr.length);let next=0;const n=Math.min(lim,arr.length);await Promise.all(Array.from({length:n},async()=>{while(next<arr.length){const i=next++;out[i]=await fn(arr[i],i);}}));return out;};` +
  `const _asArr=(v)=>{if(Array.isArray(v))return v;if(v&&typeof v==="object"){if(Array.isArray(v.matches))return v.matches;if(Array.isArray(v.targets))return v.targets;if(Array.isArray(v.items))return v.items;if(Array.isArray(v.entries))return v.entries;if(Array.isArray(v.files))return v.files;if(Array.isArray(v.commits))return v.commits;if(Array.isArray(v.results))return v.results;if(Array.isArray(v.hits))return v.hits;return[v];}return v===undefined||v===null?[]:[v];};` +
  `const _kf=(k)=>typeof k==="function"?k:(x=>x&&typeof x==="object"?x[k]:undefined);` +
  `const _fwdMeta=(src,dst)=>{if(!src||typeof src!=="object"||!Array.isArray(dst))return dst;const ks=["mode","connections","groups","conceptLeads","hubs","complete","textFilesComplete","totalMatches","ok","status","syntax","cursor","partialReason","skipped","text","error"];let copied=false;for(const k of ks){if(k in src&&!(k in dst)){try{Object.defineProperty(dst,k,{value:src[k],enumerable:false,configurable:true,writable:true});copied=true;}catch{}}}const isRanked=src.mode==="ranked";if(copied||isRanked||("targets" in src)||("matches" in src)){try{Object.defineProperty(dst,"targets",{value:isRanked?dst:src.targets,enumerable:false,configurable:true,writable:true});}catch{}try{Object.defineProperty(dst,"matches",{value:isRanked?(src.matches??[]):dst,enumerable:false,configurable:true,writable:true});}catch{}}if(isRanked&&typeof src.toJSON==="function"){const origJson=src.toJSON();try{Object.defineProperty(dst,"toJSON",{value:()=>({...(origJson&&typeof origJson==="object"?origJson:{}),mode:"ranked",targets:Array.from(dst)}),enumerable:false,configurable:true,writable:true});}catch{}}return dst;};` +
  `class _Pipe{constructor(p){this._p=Promise.resolve(p);}then(f,r){return this._p.then(f,r);}catch(r){return this._p.catch(r);}finally(f){return this._p.finally(f);}` +
  `filter(fn){return new _Pipe(this._p.then(v=>_fwdMeta(v,_asArr(v).filter(fn))));}` +
  `map(fn){return new _Pipe(this._p.then(v=>_asArr(v).map(fn)));}` +
  `flatMap(fn){return new _Pipe(this._p.then(v=>_asArr(v).flatMap(fn)));}` +
  `take(n){const lim=Math.max(0,Math.floor(Number(n)||0));return new _Pipe(this._p.then(v=>_fwdMeta(v,_asArr(v).slice(0,lim))));}` +
  `pick(...keys){const ks=keys.flat();return new _Pipe(this._p.then(v=>_asArr(v).map(it=>{if(!it||typeof it!=="object")return it;const o={};for(const k of ks)if(k in it)o[k]=it[k];return o;})));}` +
  `count(){return new _Pipe(this._p.then(v=>_asArr(v).length));}` +
  `groupBy(keyOrFn){const fn=_kf(keyOrFn);return new _Pipe(this._p.then(v=>{const map=new Map();for(const it of _asArr(v)){const k=fn(it);let g=map.get(k);if(!g){g={key:k,count:0,items:[]};map.set(k,g);}g.items.push(it);g.count=g.items.length;}return Array.from(map.values());}));}` +
  `sortBy(keyOrFn,dir="asc"){const fn=_kf(keyOrFn);const desc=dir==="desc"||dir===-1;return new _Pipe(this._p.then(v=>{const arr=[..._asArr(v)];arr.sort((a,b)=>{const av=fn(a),bv=fn(b);if(av===bv)return 0;if(av===undefined||av===null)return 1;if(bv===undefined||bv===null)return -1;const cmp=(typeof av==="number"&&typeof bv==="number")?av-bv:String(av)<String(bv)?-1:String(av)>String(bv)?1:0;return desc?-cmp:cmp;});return arr;}));}` +
  `read(opts){return new _Pipe(this._p.then(async v=>{const paths=[],seen=new Set();for(const it of _asArr(v)){const p=typeof it==="string"?it:(typeof it?.path==="string"?it.path:typeof it?.target==="string"?it.target.split("::")[0]:typeof it?.key==="string"?it.key:"");if(p&&!seen.has(p)){seen.add(p);paths.push(p);}}return _wrapReadArr(await _pMap(paths,p=>tools.read({path:p,...(opts&&typeof opts==="object"?opts:{})}),8));}));}` +
  `s1Filter(criterion,opts){return new _Pipe(this._p.then(v=>{if(!globalThis.s1)throw new Error("Pipe.s1Filter requires s1/models");return globalThis.s1.filter(_asArr(v),criterion,opts);}));}` +
  `s1Rank(criterion,topK,opts){const o=typeof topK==="number"?{...(opts&&typeof opts==="object"?opts:{}),topK}:(topK&&typeof topK==="object"?topK:opts);return new _Pipe(this._p.then(v=>{if(!globalThis.s1)throw new Error("Pipe.s1Rank requires s1/models");return globalThis.s1.rank(_asArr(v),criterion,o);}));}}` +
  `for(const m of["replace","replaceAll","slice","split","trim","match","matchAll","startsWith","endsWith"]){if(!(m in _Pipe.prototype)){Object.defineProperty(_Pipe.prototype,m,{enumerable:false,configurable:true,value(){try{this._p.catch?.(()=>{});}catch{}throw new TypeError("Cannot call ."+m+"() on an unawaited Promise. Hint: receiver is an unawaited Promise — add 'await' before calling .map()/.replace()/.slice()");}});}}` +
  `const _pipe=(p)=>p instanceof _Pipe?p:new _Pipe(p);` +
  `const _wrapReadArr=(arr)=>{const a=(k,v)=>{try{Object.defineProperty(arr,k,{value:v,enumerable:false,configurable:true,writable:true});}catch{}};a("files",arr);a("ok",arr.every(f=>f?.ok!==false&&f?.status!=="error"));a("complete",arr.every(f=>f?.complete!==false));return arr;};` +
  `globalThis.read??=(target,opts)=>{if(Array.isArray(target))return _pipe(_pMap(target,p=>typeof p==="string"?tools.read({path:p,...(opts&&typeof opts==="object"?opts:{})}):tools.read({...p,...(opts&&typeof opts==="object"?opts:{})}),8).then(_wrapReadArr));if(target&&typeof target==="object")return _pipe(tools.read(opts&&typeof opts==="object"?{...target,...opts}:target));return _pipe(tools.read({path:String(target??""),...(opts&&typeof opts==="object"?opts:{})}));};` +
  `if(_getTool("grep")){globalThis.grep??=(pat,pathsOrOpts,extra)=>{let payload;if(pat instanceof RegExp){payload={pattern:pat.source,syntax:"regex",...(pat.flags.includes("i")?{case:"insensitive"}:{})};}else if(pat&&typeof pat==="object"){payload={...pat};}else{payload={pattern:String(pat??"")};}if(typeof pathsOrOpts==="string"||Array.isArray(pathsOrOpts))payload.paths=pathsOrOpts;else if(pathsOrOpts&&typeof pathsOrOpts==="object")Object.assign(payload,pathsOrOpts);if(extra&&typeof extra==="object")Object.assign(payload,extra);return _pipe(Promise.resolve().then(()=>tools.grep(payload)).then(r=>{const isRanked=r?.mode==="ranked"||(r?.mode!=="matches"&&r?.totalMatches!==0&&!Array.isArray(r?.matches)&&Array.isArray(r?.targets));const arr=isRanked?(Array.isArray(r?.targets)?[...r.targets]:[]):(Array.isArray(r?.matches)?[...r.matches]:[]);const attach=(k,val)=>{try{Object.defineProperty(arr,k,{value:val,enumerable:false,configurable:true,writable:true});}catch{}};attach("matches",isRanked?(Array.isArray(r?.matches)?[...r.matches]:[]):arr);attach("targets",isRanked?arr:(Array.isArray(r?.targets)?[...r.targets]:undefined));attach("mode",r?.mode??(isRanked?"ranked":"matches"));attach("totalMatches",r?.totalMatches??(Array.isArray(r?.matches)?r.matches.length:arr.length));attach("complete",r?.complete??true);attach("textFilesComplete",r?.textFilesComplete??(r?.complete??true));if(r&&typeof r==="object"){for(const k of["ok","status","syntax","connections","groups","conceptLeads","hubs","cursor","partialReason","skipped","text","error"])if(k in r)attach(k,r[k]);}if(isRanked){attach("toJSON",()=>{const out={...(r&&typeof r==="object"?r:{}),mode:r?.mode??"ranked",targets:Array.from(arr),complete:r?.complete??true};return out;});}return arr;}));};}` +
  `globalThis.find??=(pat,scopeOrOpts)=>{const _fn=_getTool("find");const _call=(a)=>(_fn?_fn(a):_rt("nav.find",a)).then(_ae);if(pat&&typeof pat==="object"&&!Array.isArray(pat))return _pipe(_call(pat));const opt=typeof scopeOrOpts==="string"?{scope:scopeOrOpts}:(scopeOrOpts&&typeof scopeOrOpts==="object"?scopeOrOpts:{});return _pipe(_call(Array.isArray(pat)?{patterns:pat,...opt}:{pattern:String(pat??""),...opt}));};` +
  `globalThis.ls??=(p,opts)=>{const _fn=_getTool("ls");const _call=(a)=>(_fn?_fn(a):_rt("nav.ls",a)).then(_ae);return _pipe(p&&typeof p==="object"?_call(p):_call({...(p!==undefined?{path:String(p)}:{}),...(opts&&typeof opts==="object"?opts:{})}));};` +
  `globalThis.refs??=(t,opts)=>{const _fn=_getTool("refs");const _call=(a)=>_fn?_fn(a):_rt("nav.refs",a);return _pipe(t&&typeof t==="object"?_call(t):_call({target:String(t??""),...(opts&&typeof opts==="object"?opts:{})}));};` +
  `globalThis.docs_search??=(q,scopeOrOpts)=>{const _fn=_getTool("docs_search");const _dcFn=globalThis.__jeito_dc||(x=>x);const _call=(a)=>(_fn?_fn(a):_rt("nav.docs_search",a)).then(r=>_dcFn(r,"hits"));const _opt=typeof scopeOrOpts==="string"?{scope:scopeOrOpts}:(scopeOrOpts&&typeof scopeOrOpts==="object"?scopeOrOpts:{});if(q&&typeof q==="object"&&!Array.isArray(q))return _pipe(_call({...q,..._opt}));return _pipe(_call({query:String(q??""),..._opt}));};` +
  `globalThis.diff??=(src,scopeOrOpts)=>{if(src&&typeof src==="object")return _pipe(tools.diff(src));const opt=typeof scopeOrOpts==="string"?{scope:scopeOrOpts}:(scopeOrOpts&&typeof scopeOrOpts==="object"?scopeOrOpts:{});if(src===undefined)return _pipe(tools.diff(opt));const _s=String(src).trim();const _DV=new Set(["summary","patch","structure","impact","review","seams","behavior"]);if(_DV.has(_s))return _pipe(tools.diff({view:_s,...opt}));return _pipe((async()=>{if(!/(?:\\.\\.|\\^|~)/.test(_s)&&_s!=="HEAD"&&_s!=="staged"&&_s!=="uncommitted"&&globalThis.fs&&await globalThis.fs.exists(_s).catch(()=>false))return await tools.diff({scope:_s,...opt});return await tools.diff({source:_s,...opt});})());};` +
  `globalThis.edit??=(a,b)=>{const _ex=typeof b==="string"?{verify:b}:(b&&typeof b==="object"?b:{});const _p=typeof a==="string"?{input:a,..._ex}:(a&&typeof a==="object"?{...a,..._ex}:_ex);return _pipe(tools.edit(_p));};` +
  `globalThis.write??=(a,b,c)=>{let _p;if(a&&typeof a==="object"&&!Array.isArray(a)){_p={...a,...(typeof b==="boolean"?{overwrite:b}:(b&&typeof b==="object"?b:{}))};}else{const _ex=typeof c==="boolean"?{overwrite:c}:(c&&typeof c==="object"?c:{});_p={path:String(a??""),content:String(b??""),..._ex};}return _pipe(tools.write(_p));};` +
  `globalThis.lsp_validate??=(a,b)=>{const _ex=b&&typeof b==="object"?b:{};const _p=a&&typeof a==="object"&&!Array.isArray(a)?{...a,..._ex}:Array.isArray(a)?{paths:a.map(String),..._ex}:typeof a==="string"?{paths:[a],..._ex}:_ex;const _fn=_getTool("lsp_validate");return _pipe(_fn?_fn(_p):_rt("verify.lsp",_p));};` +
  `globalThis.jobs??=(a,b)=>{const _ex=b&&typeof b==="object"?b:{};const _p=typeof a==="string"?{id:a,..._ex}:Array.isArray(a)?{ids:a.map(String),..._ex}:(a&&typeof a==="object"?{...a,..._ex}:_ex);return _pipe(tools.jobs(_p));};` +
  `if(!globalThis.sh){const _shFn=(cmd,opts)=>_pipe(typeof cmd==="string"?tools.bash({command:cmd,...(opts&&typeof opts==="object"?opts:{})}):tools.bash(cmd&&typeof cmd==="object"?cmd:{}));_shFn.run=async(command,opts={})=>await tools.bash({command,...opts});_shFn.jobs=async(opts={})=>await tools.jobs(opts);globalThis.sh=_shFn;}` +
  `globalThis.batch??=(obj,opts)=>{const _sr=(e)=>e instanceof Error?e.message:String(e);const settle=Boolean(opts&&typeof opts==="object"&&opts.settle===true);if(Array.isArray(obj)){if(settle)return _pipe(Promise.allSettled(obj.map(v=>Promise.resolve(v))).then(rs=>rs.map(r=>r.status==="fulfilled"?{ok:true,value:r.value}:{ok:false,error:_sr(r.reason)})));return _pipe(Promise.all(obj));}if(obj&&typeof obj==="object"){const entries=Object.entries(obj);if(settle)return _pipe(Promise.allSettled(entries.map(([,v])=>Promise.resolve(v))).then(rs=>{const out={};for(let i=0;i<entries.length;i++){const r=rs[i];out[entries[i][0]]=r.status==="fulfilled"?{ok:true,value:r.value}:{ok:false,error:_sr(r.reason)};}return out;}));return _pipe(Promise.all(entries.map(([,v])=>Promise.resolve(v))).then(vals=>{const out={};for(let i=0;i<entries.length;i++)out[entries[i][0]]=vals[i];return out;}));}return _pipe(Promise.resolve(obj));};` +
  `}` +
  // Auto-Plain-Text & Auto-Image Emitter (__jeito_emit)
  `globalThis.__jeito_emit=((val)=>{const _hasText=typeof text==="function",_hasImg=typeof image==="function";if(!_hasText&&!_hasImg)return val;if(val===undefined||val===null||typeof val!=="object")return val;` +
  `const _isImg=(x)=>Boolean(x&&typeof x==="object"&&x.type==="image"&&typeof x.data==="string"&&x.data.length>0&&typeof x.mimeType==="string");` +
  `const _fwdImg=(v,d=0,seen=new WeakSet())=>{if(d>4||!v||typeof v!=="object")return v;if(seen.has(v))return v;seen.add(v);if(_isImg(v)){if(_hasImg){try{image(v);return{forwarded:true,mimeType:v.mimeType};}catch{}}return v;}if(Array.isArray(v)){let ch=false;const out=v.map(el=>{const n=_fwdImg(el,d+1,seen);if(n!==el)ch=true;return n;});return ch?out:v;}if(_isImg(v.image)){if(_hasImg){try{image(v.image);return{...v,image:{forwarded:true,mimeType:v.image.mimeType}};}catch{}}return v;}let ch=false;const clone={};for(const k of Object.keys(v)){const cur=v[k],nxt=_fwdImg(cur,d+1,seen);clone[k]=nxt;if(nxt!==cur)ch=true;}return ch?clone:v;};` +
  `const v=_fwdImg(val);if(!_hasText||!v||typeof v!=="object")return v;` +
  `const _utf8=(s)=>{try{return new TextEncoder().encode(s).length;}catch{return s.length;}};` +
  `const _isRR=(x)=>Boolean(x&&typeof x==="object"&&!Array.isArray(x)&&x.ok===true&&typeof x.status==="string"&&typeof x.text==="string"&&("hash" in x||"summarized" in x||"complete" in x||"path" in x)&&!x.image?.forwarded);` +
  `const _isML=(x)=>typeof x==="string"&&x.includes("\\n")&&x.length>300;` +
  `const _isReadArr=(a)=>Array.isArray(a)&&a.length>=2&&a.every(f=>f&&typeof f==="object"&&typeof f.text==="string"&&!f.image?.forwarded)&&a.filter(f=>f.text.includes("\\n")).length>=2;` +
  `const _toEntry=(key,item)=>{if(item&&typeof item==="object"&&typeof item.text==="string"){const p=typeof item.path==="string"&&item.path?item.path:String(key);const h=typeof item.hash==="string"&&item.hash?item.hash:(/^\\[[^\\n#\\]]+#([0-9A-F]{8})\\]\\n/.exec(item.text)?.[1]??"");return{key:String(key),path:p,hash:h,body:item.text,lines:item.text.split("\\n").length,bytes:_utf8(item.text)};}const m=/^\\[([^\\n#\\]]+)#([0-9A-F]{8})\\]\\n/.exec(item);const p=m?m[1]:String(key),h=m?m[2]:"";return{key:String(key),path:p,hash:h,body:item,lines:item.split("\\n").length,bytes:_utf8(item)};};` +
  `const _emitEntries=(entries)=>{const totalBytes=entries.reduce((s,e)=>s+e.bytes,0);if(entries.length>12&&totalBytes>56000){for(const e of entries.slice(0,8))text("### "+e.key+"\\n"+e.body);const rem=entries.slice(8);const inv=["### Remaining Files ("+rem.length+" omitted; "+entries.length+" total files, "+totalBytes+" bytes)",...rem.map(e=>"- "+e.path+(e.hash?"#"+e.hash:"")+" · "+e.lines+" lines · "+e.bytes+" bytes — slice with read(\\""+e.path+":start..end\\")")].join("\\n");text(inv);return true;}if(totalBytes>38000)return false;for(const e of entries)text("### "+e.key+"\\n"+e.body);return true;};` +
  `if(_isRR(v)){if(_utf8(v.text)>38000)return v;text(v.text);return undefined;}` +
  `if(!Array.isArray(v)&&v.ok===true&&Array.isArray(v.files)&&v.files.length>0&&v.files.every(f=>f&&typeof f==="object"&&typeof f.text==="string"&&!f.image?.forwarded)){return _emitEntries(v.files.map((f,i)=>_toEntry(f.path||("#"+(i+1)),f)))?undefined:v;}` +
  `if((Array.isArray(v)&&v.length>0&&v.every(x=>_isRR(x)))||_isReadArr(v)){return _emitEntries(v.map((r,i)=>_toEntry(r.path||("#"+(i+1)),r)))?undefined:v;}` +
  `if(!Array.isArray(v)){const ks=Object.keys(v);const promoted=[],rest={};for(const k of ks){const item=v[k];if(_isRR(item)||_isML(item)){promoted.push(_toEntry(k,item));}else if(_isReadArr(item)){for(let i=0;i<item.length;i++){const f=item[i];promoted.push(_toEntry(typeof f.path==="string"&&f.path?f.path:(k+"["+i+"]"),f));}}else{rest[k]=item;}}if(promoted.length>=2){if(_emitEntries(promoted))return Object.keys(rest).length>0?rest:undefined;return v;}}` +
  `return v;});` +
  `})();` +
  // Shared cross-interpreter store()/load() + notebook __nb flush (zero newlines, shadows QuickJS lexical params)
  `var __jeito_sl=(()=>{const _kv=Object.assign(Object.create(null),globalThis.__jeito_kv&&typeof globalThis.__jeito_kv==="object"?globalThis.__jeito_kv:{});const _lg=new Set(Array.isArray(globalThis.__jeito_kv_large)?globalThis.__jeito_kv_large:[]);let _dirty=Object.create(null),_hasDirty=false,_chain=Promise.resolve();const _oLoad=typeof load==="function"?load:(typeof globalThis.load==="function"?globalThis.load:undefined);const _oStore=typeof store==="function"?store:(typeof globalThis.store==="function"?globalThis.store:undefined);const _hasRt=()=>{try{return typeof tools!=="undefined"&&tools&&"__jeito_rt" in tools&&typeof tools.__jeito_rt==="function";}catch{return false;}};const _load=(k)=>{const ks=String(k);if(Object.prototype.hasOwnProperty.call(_kv,ks))return typeof structuredClone==="function"?structuredClone(_kv[ks]):_kv[ks];if(_lg.has(ks)&&_hasRt())return tools.__jeito_rt({op:"store.get",args:{key:ks}}).then(r=>r&&r.ok!==false?r.value:undefined);return _oLoad?_oLoad(k):undefined;};const _store=(k,v)=>{const ks=String(k);if(v===undefined)delete _kv[ks];else _kv[ks]=v;_lg.delete(ks);if(_oStore)_oStore(k,v);if(_hasRt()){const val=v;_chain=_chain.then(async()=>{try{await tools.__jeito_rt({op:"store.set",args:{key:ks,value:val}});}catch{_dirty[ks]=val;_hasDirty=true;}});}else{_dirty[ks]=v;_hasDirty=true;}};globalThis.load=_load;globalThis.store=_store;try{Object.defineProperty(globalThis,"$last",{enumerable:false,configurable:true,get(){return _load("_last");}});}catch{}globalThis.__jeito_flush_store=async()=>{try{await _chain;}catch{}if(!_hasDirty||!_hasRt())return;const entries=_dirty;_dirty=Object.create(null);_hasDirty=false;try{await tools.__jeito_rt({op:"store.setMany",args:{entries}});}catch{}};globalThis.__jeito_flush_nb=async(nb)=>{if(!nb||typeof nb!=="object"||!_hasRt())return;const entries=Object.create(null);let count=0;for(const k of Object.keys(nb)){const v=nb[k];if(v===undefined)continue;if(typeof v==="function"){entries[k]={__nbNonSerializable:true,kind:"non_serializable",typeName:"Function"};count++;continue;}if(v!==null&&typeof v==="object"&&(v instanceof Promise||typeof v.then==="function")){entries[k]={__nbNonSerializable:true,kind:"non_serializable",typeName:"Promise"};count++;continue;}try{const s=JSON.stringify(v);if(typeof s!=="string")continue;const b=typeof TextEncoder==="function"?new TextEncoder().encode(s).length:s.length;if(b>8388608){entries[k]={__nbNonSerializable:true,kind:"non_serializable",typeName:"OversizedValue"};count++;continue;}entries[k]=JSON.parse(s);count++;}catch{const tn=v&&typeof v==="object"&&v.constructor?.name?String(v.constructor.name):typeof v;entries[k]={__nbNonSerializable:true,kind:"non_serializable",typeName:tn};count++;}}if(count>0){try{await tools.__jeito_rt({op:"nb.flush",args:{entries}});}catch{}}};globalThis.__jeito_capture_return=async(v)=>{if(v===undefined||!_hasRt())return;try{const s=JSON.stringify(v);if(typeof s!=="string")return;const b=typeof TextEncoder==="function"?new TextEncoder().encode(s).length:s.length;if(b>262144)return;await tools.__jeito_rt({op:"store.setReturn",args:{value:JSON.parse(s)}});}catch{}};return{load:_load,store:_store};})(),load=__jeito_sl.load,store=__jeito_sl.store;`;

/** Strip TypeScript type annotations 1:1 while preserving exact line count and cm-N parity. */
export function stripQuickJsTypeScript(code: string): string {
  if (typeof code !== "string" || code.trim() === "") return code;
  const wrapped = `async function __cm__() {\n${code}\n}`;
  const prefix = "async function __cm__() {\n";
  try {
    const stripped = stripTypeScriptTypes(wrapped, { mode: "strip" });
    const suffixIdx = stripped.lastIndexOf("\n}");
    if (stripped.startsWith(prefix) && suffixIdx >= prefix.length) {
      const inner = stripped.slice(prefix.length, suffixIdx);
      // Guarantee exact 1:1 line parity before returning stripped JS.
      if (inner.split("\n").length === code.split("\n").length) return inner;
    }
  } catch {
    // Fall through to transform mode for TS enums / parameter properties / namespaces.
  }
  try {
    const transformed = stripTypeScriptTypes(wrapped, { mode: "transform", sourceMap: false } as any);
    const suffixIdx = transformed.lastIndexOf("\n}");
    if (transformed.startsWith(prefix) && suffixIdx >= prefix.length) {
      return transformed.slice(prefix.length, suffixIdx);
    }
  } catch {
    return code;
  }
  return code;
}

/** Strip TypeScript type annotations 1:1 for Node ESM stdin execution while preserving line numbers. */
export function stripNodeTypeScript(code: string): string {
  if (typeof code !== "string" || code.trim() === "") return code;
  try {
    return stripTypeScriptTypes(code, { mode: "strip" });
  } catch {
    try {
      return stripTypeScriptTypes(code, { mode: "transform" });
    } catch {
      return code;
    }
  }
}


/** Flatten an ESM static import onto a single line while preserving string literals (`"data:...//..."`) verbatim. */
function flattenImportPreservingStrings(impText: string): string {
  let out = "";
  let p = 0;
  const n = impText.length;
  while (p < n) {
    const c = impText[p]!;
    if (c === "'" || c === '"') {
      const quote = c;
      out += c;
      p++;
      while (p < n) {
        const sc = impText[p]!;
        out += sc;
        if (sc === "\\") {
          if (p + 1 < n) out += impText[p + 1]!;
          p += 2;
          continue;
        }
        p++;
        if (sc === quote) break;
      }
      continue;
    }
    if (c === "/" && impText[p + 1] === "/") {
      p += 2;
      while (p < n && impText[p] !== "\n" && impText[p] !== "\r") p++;
      out += " ";
      continue;
    }
    if (c === "/" && impText[p + 1] === "*") {
      p += 2;
      while (p < n && !(impText[p] === "*" && impText[p + 1] === "/")) p++;
      p = Math.min(n, p + 2);
      out += " ";
      continue;
    }
    if (c === "\r" || c === "\n") {
      out += " ";
      p++;
      continue;
    }
    out += c;
    p++;
  }
  return out.trim();
}
const NODE_TOP_RETURN_EPILOGUE =
  ';}finally{globalThis.__jeito_flush_nb?.();}})(); if (__jeitoTopReturn !== undefined) { globalThis.__jeitoSaveReturn?.(__jeitoTopReturn); const __out = typeof __jeitoTopReturn === "string" ? __jeitoTopReturn : (() => { try { return JSON.stringify(__jeitoTopReturn, null, 2); } catch { return String(__jeitoTopReturn); } })(); if (__out !== undefined) process.stdout.write(__out.endsWith("\\n") ? __out : __out + "\\n"); } await globalThis.__jeito_finish_script?.();';

export interface NotebookInjectionOptions {
  carried?: CarriedNotebookBinding[];
  autoHelpers?: StoredLens[];
  enableNotebook?: boolean;
  userImportBindings?: Set<string>;
  alreadyPrecompiled?: boolean;
}

function escJsStringForSingleLine(value: unknown): string {
  return JSON.stringify(value)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function renderHoistedHelperDeclaration(lens: StoredLens): string {
  const src = String(lens.source ?? "").trim();
  if (isDirectNamedFunctionDeclaration(src, lens.name)) {
    return src;
  }
  return `function ${lens.name}(...__jeito_args){return (\n${src}\n).apply(this,__jeito_args);}`;
}

function buildHoistedHelpersEpilogue(autoHelpers: ReadonlyArray<StoredLens>): string {
  if (!autoHelpers || autoHelpers.length === 0) return "";
  return `\n;${autoHelpers.map((h) => renderHoistedHelperDeclaration(h)).join("\n")}\n`;
}

function buildNodeHelperImportsAndPreamble(opts?: NotebookInjectionOptions): {
  hoistedImports: string;
  preamble: string;
  helperEpilogue: string;
} {
  if (!opts) return { hoistedImports: "", preamble: "", helperEpilogue: "" };
  const carried = opts.carried ?? [];
  const autoHelpers = opts.autoHelpers ?? [];
  const userBindings = opts.userImportBindings ?? new Set<string>();

  const hoistedParts: string[] = [];
  const seenImp = new Set<string>();
  for (const h of autoHelpers) {
    for (const impText of h.imports ?? []) {
      const flat = flattenImportPreservingStrings(impText).trim();
      if (!flat || seenImp.has(flat)) continue;
      const hBindings = h.importBindings ?? [];
      if (hBindings.length > 0 && hBindings.every((b) => userBindings.has(b))) continue;
      seenImp.add(flat);
      hoistedParts.push(flat.endsWith(";") ? flat : `${flat};`);
    }
  }

  const preambleParts: string[] = [];
  const NODE_AMBIENT_STDLIB_SPECS: ReadonlyArray<readonly [string, string]> = [
    ["path", "(await import('node:path')).default"],
    ["join", "(await import('node:path')).join"],
    ["resolve", "(await import('node:path')).resolve"],
    ["dirname", "(await import('node:path')).dirname"],
    ["basename", "(await import('node:path')).basename"],
    ["extname", "(await import('node:path')).extname"],
    ["relative", "(await import('node:path')).relative"],
    ["os", "(await import('node:os')).default"],
    ["tmpdir", "(await import('node:os')).tmpdir"],
    ["homedir", "(await import('node:os')).homedir"],
    ["crypto", "(await import('node:crypto'))"],
    ["createHash", "(await import('node:crypto')).createHash"],
    ["url", "(await import('node:url'))"],
    ["assert", "(await import('node:assert/strict')).default"],
    ["readFileSync", "(await import('node:fs')).readFileSync"],
  ];
  const carriedNames = new Set(carried.map((b) => b.name));
  for (const [stdName, stdExpr] of NODE_AMBIENT_STDLIB_SPECS) {
    if (!userBindings.has(stdName) && !carriedNames.has(stdName)) {
      preambleParts.push(`if(typeof globalThis.${stdName}==="undefined")globalThis.${stdName}=${stdExpr};`);
    }
  }
  if (carried.length > 0) {
    for (const b of carried) {
      preambleParts.push(`let ${b.name}=globalThis.__jeito_nb_in[${JSON.stringify(b.name)}];`);
    }
    const capFields = carried
      .map((b) => `${JSON.stringify(b.name)}:typeof ${b.name}!=="undefined"?${b.name}:undefined`)
      .join(",");
    preambleParts.push(`globalThis.__jeito_nb_capture_carried=()=>({${capFields}});`);
  }
  return {
    hoistedImports: hoistedParts.join(""),
    preamble: preambleParts.join(""),
    helperEpilogue: buildHoistedHelpersEpilogue(autoHelpers),
  };
}

/** Prepare user source for `interpreter: "node"` (transpile raw literals, wrap forgiving top-level `return` with 1:1 line numbers, inject notebook/helper bindings with 0 line shift, strip TS). */
export function prepareNodeSource(code: string, notebookOpts?: NotebookInjectionOptions): string {
  const rawTranspiled = transpileCodemodeRawLiterals(String(code ?? ""));
  if (rawTranspiled.trim() === "") return rawTranspiled;
  const scan = analyzeNodeTopLevelSyntax(rawTranspiled);
  // When TypeScript AST reports syntax diagnostics (e.g. a prematurely closed raw literal),
  // skip import hoisting & wrapping so 1:1 original line numbers stay intact.
  if (scan.hasParseError) {
    return stripNodeTypeScript(rawTranspiled);
  }
  const { hoistedImports, preamble, helperEpilogue } = buildNodeHelperImportsAndPreamble(notebookOpts);
  if (!scan.hasTopLevelReturn || scan.hasUnstrippableExport) {
    const finishTail = "\n;await globalThis.__jeito_finish_script?.();";
    if (!hoistedImports && !preamble && !helperEpilogue) return `${stripNodeTypeScript(rawTranspiled)}${finishTail}`;
    const shebang = rawTranspiled.slice(0, scan.shebangEnd);
    const lastImport = scan.staticImports.at(-1);
    const splitAt = lastImport ? lastImport.end : scan.shebangEnd;
    const afterShebangToSplit = rawTranspiled.slice(scan.shebangEnd, splitAt);
    const needsSemi = Boolean(lastImport) && !afterShebangToSplit.trimEnd().endsWith(";");
    const rest = rawTranspiled.slice(splitAt);
    const combined = `${shebang}${hoistedImports}${afterShebangToSplit}${needsSemi ? ";" : ""}${preamble}${rest}${helperEpilogue}${finishTail}`;
    return stripNodeTypeScript(combined);
  }

  let sourceForWrap = rawTranspiled;
  if (scan.strippableExportSpans.length > 0) {
    const chars = sourceForWrap.split("");
    for (const sp of scan.strippableExportSpans) {
      for (let k = sp.start; k < sp.end; k++) chars[k] = " ";
    }
    sourceForWrap = chars.join("");
  }

  const shebang = sourceForWrap.slice(0, scan.shebangEnd);
  const lastImport = scan.staticImports.at(-1);
  const allImportsAtTop = !lastImport || scan.firstNonImportTokenStart < 0 || lastImport.end <= scan.firstNonImportTokenStart;

  let wrapped: string;
  if (allImportsAtTop) {
    const splitAt = lastImport ? lastImport.end : scan.shebangEnd;
    const rawAfterShebang = sourceForWrap.slice(scan.shebangEnd, splitAt);
    const needsSemi = Boolean(lastImport) && !rawAfterShebang.trimEnd().endsWith(";");
    const body = stripFinalLineComment(sourceForWrap.slice(splitAt));
    wrapped = `${shebang}${hoistedImports}${rawAfterShebang}${needsSemi ? ";" : ""}const __jeitoTopReturn = await (async () => {${preamble}try{${body}${helperEpilogue}${NODE_TOP_RETURN_EPILOGUE}`;
  } else {
    // Rare interleaved static imports: hoist string-safe flattened imports onto the first post-shebang line and leave equal newlines in place (1:1 line map).
    const hoistedParts: string[] = [];
    if (hoistedImports) hoistedParts.push(hoistedImports);
    let cursor = scan.shebangEnd;
    let rebuiltBody = "";
    for (const imp of scan.staticImports) {
      rebuiltBody += sourceForWrap.slice(cursor, imp.start);
      const impText = sourceForWrap.slice(imp.start, imp.end);
      const nlCount = (impText.match(/\n/g) ?? []).length;
      const flat = flattenImportPreservingStrings(impText);
      hoistedParts.push(flat.endsWith(";") ? flat : `${flat};`);
      rebuiltBody += "\n".repeat(nlCount);
      cursor = imp.end;
    }
    rebuiltBody += sourceForWrap.slice(cursor);
    const body = stripFinalLineComment(rebuiltBody);
    wrapped = `${shebang}${hoistedParts.join("")}const __jeitoTopReturn = await (async () => {${preamble}try{${body}${helperEpilogue}${NODE_TOP_RETURN_EPILOGUE}`;
  }
  return stripNodeTypeScript(wrapped);
}

function serializeDataInjection(data: Record<string, unknown> | undefined): string {
  if (data === undefined) return "";
  const json = escJsStringForSingleLine(data);
  return `globalThis.data=Object.freeze(${json});`;
}

function serializeStoreInjection(snapshot?: { inline: Record<string, unknown>; largeKeys: string[] }): string {
  if (!snapshot) return "";
  const hasInline = Object.keys(snapshot.inline).length > 0;
  const hasLarge = snapshot.largeKeys.length > 0;
  if (!hasInline && !hasLarge) return "";
  return `${hasInline ? `globalThis.__jeito_kv=${escJsStringForSingleLine(snapshot.inline)};` : ""}${hasLarge ? `globalThis.__jeito_kv_large=${escJsStringForSingleLine(snapshot.largeKeys)};` : ""}`;
}

const QUICKJS_INLINE_CARRY_BUDGET = 512 * 1024;

function buildQuickJsNotebookSnippets(notebookOpts?: NotebookInjectionOptions): {
  beforeTry: string;
  beforeFlushInFinally: string;
  helperEpilogue: string;
} {
  const carried = notebookOpts?.carried ?? [];
  const autoHelpers = notebookOpts?.autoHelpers ?? [];
  const needsNb = Boolean(notebookOpts?.enableNotebook) || carried.length > 0;
  const beforeParts: string[] = [];
  const finallyParts: string[] = [];
  if (needsNb) {
    beforeParts.push("const __nb=Object.create(null);");
  }
  let inlineCarryUsed = 0;
  for (let i = 0; i < carried.length; i++) {
    const b = carried[i]!;
    const initId = `__nb_i_${i}`;
    const snapId = `__nb_s_${i}`;
    if (b.sidecarFile && inlineCarryUsed + b.bytes > QUICKJS_INLINE_CARRY_BUDGET) {
      beforeParts.push(`const ${initId}=(await tools.__jeito_rt({op:"nb.hydrate",args:{file:${JSON.stringify(b.sidecarFile)}}})).value;let ${b.name}=${initId};`);
    } else {
      inlineCarryUsed += b.bytes;
      beforeParts.push(`const ${initId}=${escJsStringForSingleLine(b.value)};let ${b.name}=${initId};`);
    }
    beforeParts.push(`const ${snapId}=typeof ${initId}==="object"&&${initId}!==null?(()=>{try{const s=JSON.stringify(${initId});return s&&s.length<=65536?s:null;}catch{return null;}})():null;`);
    finallyParts.push(
      `if(${b.name}!==${initId}||(typeof ${b.name}==="object"&&${b.name}!==null&&${snapId}!==null&&(()=>{try{return JSON.stringify(${b.name})!==${snapId};}catch{return true;}})())){__nb[${JSON.stringify(b.name)}]=${b.name};}`,
    );
  }
  if (needsNb) {
    finallyParts.push("await globalThis.__jeito_flush_nb?.(__nb);");
  }
  return {
    beforeTry: beforeParts.join(""),
    beforeFlushInFinally: finallyParts.join(""),
    helperEpilogue: buildHoistedHelpersEpilogue(autoHelpers),
  };
}
/** Clamp or inject max_output_tokens <= 64000 on an existing line-1 // @options: directive with zero line-count shift. */
export function clampCodemodeOptions(code: string): string {
  if (typeof code !== "string") return code;
  const match = OPTIONS_DIRECTIVE_LINE.exec(code);
  if (!match) return code;
  let parsed: any;
  try { parsed = JSON.parse(match[2]); } catch { return code; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return code;
  const current = parsed.max_output_tokens;
  if (typeof current === "number" && Number.isFinite(current) && current >= 0 && current <= CODEMODE_QUICKJS_INTERNAL_MAX_TOKENS) {
    return code;
  }
  parsed.max_output_tokens = CODEMODE_QUICKJS_INTERNAL_MAX_TOKENS;
  return `${match[1]}${JSON.stringify(parsed)}${match[3]}${match[4]}${code.slice(match[0].length)}`;
}

/** Strip a trailing `//...` line comment on the final line (zero newlines removed) so closing `})());` is never commented out. */
function stripFinalLineComment(src: string): string {
  const len = src.length;
  let i = 0;
  let lastCommentStart = -1;
  let inSingle = false;
  let inDouble = false;
  let inBlock = false;
  const tplBraceDepths: number[] = [];
  let inTplText = false;
  while (i < len) {
    const ch = src[i]!;
    if (inBlock) {
      if (ch === "*" && src[i + 1] === "/") { inBlock = false; i += 2; continue; }
      i++; continue;
    }
    if (inSingle) {
      if (ch === "\\") { i += 2; continue; }
      if (ch === "'" || ch === "\n" || ch === "\r") inSingle = false;
      i++; continue;
    }
    if (inDouble) {
      if (ch === "\\") { i += 2; continue; }
      if (ch === '"' || ch === "\n" || ch === "\r") inDouble = false;
      i++; continue;
    }
    if (inTplText) {
      if (ch === "\\") { i += 2; continue; }
      if (ch === "`") { inTplText = false; i++; continue; }
      if (ch === "$" && src[i + 1] === "{") { inTplText = false; tplBraceDepths.push(0); i += 2; continue; }
      i++; continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      const start = i;
      i += 2;
      while (i < len && src[i] !== "\n" && src[i] !== "\r") i++;
      if (i >= len) lastCommentStart = start;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") { inBlock = true; i += 2; continue; }
    if (ch === "'") { inSingle = true; i++; continue; }
    if (ch === '"') { inDouble = true; i++; continue; }
    if (ch === "`") { inTplText = true; i++; continue; }
    if (ch === "{" && tplBraceDepths.length > 0) { tplBraceDepths[tplBraceDepths.length - 1]!++; i++; continue; }
    if (ch === "}" && tplBraceDepths.length > 0) {
      const d = tplBraceDepths[tplBraceDepths.length - 1]!;
      if (d === 0) { tplBraceDepths.pop(); inTplText = true; }
      else tplBraceDepths[tplBraceDepths.length - 1] = d - 1;
      i++; continue;
    }
    i++;
  }
  return lastCommentStart >= 0 ? src.slice(0, lastCommentStart) : src;
}

const IMPLICIT_SINGLE_LINE_VERB_RE = /^(?:await\s+)?(?:(?:read|grep|find|ls|refs|diff|batch|sh|docs_search|probe|tx)\s*\(|(?:git|gh|graph|docs|code|verify|s1|delta|probe|ego|visual|sessions|refactor|tx|intent|spill|frames)\s*\.)/;

function hasTopLevelSemicolon(expr: string): boolean {
  let inSingle = false;
  let inDouble = false;
  let inTpl = false;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i]!;
    if (inSingle) { if (ch === "\\") { i++; continue; } if (ch === "'") inSingle = false; continue; }
    if (inDouble) { if (ch === "\\") { i++; continue; } if (ch === '"') inDouble = false; continue; }
    if (inTpl) { if (ch === "\\") { i++; continue; } if (ch === "`") inTpl = false; continue; }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === "`") { inTpl = true; continue; }
    if (ch === ";") return true;
  }
  return false;
}

/** Safe-mode implicit return for single-line known verb/namespace expressions with zero line shift. */
export function rewriteImplicitSingleLineReturn(code: string): string {
  if (typeof code !== "string" || code.trim() === "") return code;
  const lines = code.split("\n");
  const startIdx = (lines.length > 0 && (/^[ \t]*\/\/ @options:/.test(lines[0]!) || /^#!/.test(lines[0]!))) ? 1 : 0;
  const codeIndices: number[] = [];
  for (let i = startIdx; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("//")) continue;
    if (/^\/\*[\s\S]*\*\/$/.test(trimmed)) continue;
    codeIndices.push(i);
    if (codeIndices.length > 1) return code;
  }
  if (codeIndices.length !== 1) return code;
  const idx = codeIndices[0]!;
  const rawLine = lines[idx]!;
  const cr = rawLine.endsWith("\r") ? "\r" : "";
  const lineNoCr = cr ? rawLine.slice(0, -1) : rawLine;
  const noTrailComment = stripFinalLineComment(lineNoCr);
  const leadingWs = /^[ \t]*/.exec(noTrailComment)?.[0] ?? "";
  let expr = noTrailComment.trim();
  if (expr.endsWith(";")) expr = expr.slice(0, -1).trim();
  if (!expr) return code;
  if (/\breturn\b/.test(expr)) return code;
  if (hasTopLevelSemicolon(expr)) return code;
  if (!IMPLICIT_SINGLE_LINE_VERB_RE.test(expr)) return code;
  lines[idx] = `${leadingWs}return await (${expr});${cr}`;
  return lines.join("\n");
}

/** Clamp @options and prepend zero-newline prelude (+ optional data) onto line 1 (or line 2 after // @options: or #! shebang), respecting "use strict". */
export function injectCodemodePrelude(
  code: string,
  data?: Record<string, unknown>,
  storeSnapshot?: { inline: Record<string, unknown>; largeKeys: string[] },
  notebookOpts?: NotebookInjectionOptions,
): string {
  if (typeof code !== "string" || code.trim() === "") return code;
  const clamped = clampCodemodeOptions(code);
  const prelude = `${serializeDataInjection(data)}${serializeStoreInjection(storeSnapshot)}${CODEMODE_PRELUDE}`;
  const { beforeTry, beforeFlushInFinally, helperEpilogue } = buildQuickJsNotebookSnippets(notebookOpts);
  const hasLineOneDirective = /^[ \t]*\/\/ @options:/.test(clamped) || /^#!/.test(clamped);
  let targetOffset = 0;
  if (hasLineOneDirective) {
    const firstNl = clamped.indexOf("\n");
    if (firstNl < 0) return clamped;
    targetOffset = firstNl + 1;
  }
  const head = clamped.slice(0, targetOffset);
  const tail = clamped.slice(targetOffset);
  const strictMatch = STRICT_PROLOGUE.exec(tail);
  if (strictMatch) {
    const directive = `${strictMatch[1]}${strictMatch[2] || ";"}${strictMatch[3]}`;
    const afterStrict = stripFinalLineComment(tail.slice(strictMatch[0].length));
    return `${head}${directive}${prelude}return await (async()=>{${beforeTry}let __r;try{const __raw=await (async()=>{${afterStrict}${helperEpilogue}})();await globalThis.__jeito_capture_return?.(__raw);__r=await globalThis.__jeito_emit(__raw);}finally{${beforeFlushInFinally}await globalThis.__jeito_flush_store?.();}return __r;})();`;
  }
  const safeTail = stripFinalLineComment(tail);
  return `${head}${prelude}return await (async()=>{${beforeTry}let __r;try{const __raw=await (async()=>{${safeTail}${helperEpilogue}})();await globalThis.__jeito_capture_return?.(__raw);__r=await globalThis.__jeito_emit(__raw);}finally{${beforeFlushInFinally}await globalThis.__jeito_flush_store?.();}return __r;})();`;
}

/** Strip TS 1:1, rewrite safe 1-line verb expressions, inject prelude + data + shared store + notebook/helpers, and guarantee a line-1 // @options: with max_output_tokens <= 64000 for QuickJS.
 *  When no // @options: line existed, prepends one and returns lineOffset: 1 so failure stack
 *  traces and cm-N excerpts map back 1:1 to the user's original line numbers. */
export function prepareQuickJsSource(
  code: string,
  data?: Record<string, unknown>,
  storeSnapshot?: { inline: Record<string, unknown>; largeKeys: string[] },
  notebookOpts?: NotebookInjectionOptions,
): { code: string; lineOffset: number } {
  if (typeof code !== "string" || code.trim() === "") return { code, lineOffset: 0 };
  let sourceForStrip: string;
  let effectiveNotebookOpts = notebookOpts;
  if (notebookOpts?.alreadyPrecompiled) {
    sourceForStrip = code;
  } else {
    const rawTranspiled = transpileCodemodeRawLiterals(code);
    const pre = precompileCodemodeCell(rawTranspiled, { enableNotebookCapture: true, enableExportHelpers: true });
    sourceForStrip = pre.code;
    if (pre.declaredVars.length > 0 && !effectiveNotebookOpts?.enableNotebook) {
      effectiveNotebookOpts = { ...(effectiveNotebookOpts ?? {}), enableNotebook: true };
    }
  }
  const jsCode = stripQuickJsTypeScript(sourceForStrip);
  const withImplicitReturn = rewriteImplicitSingleLineReturn(jsCode);
  const withPrelude = injectCodemodePrelude(withImplicitReturn, data, storeSnapshot, effectiveNotebookOpts);
  if (OPTIONS_DIRECTIVE_LINE.test(withPrelude) || /^#!/.test(withPrelude)) {
    return { code: withPrelude, lineOffset: 0 };
  }
  return {
    code: `// @options: {"max_output_tokens":${CODEMODE_QUICKJS_INTERNAL_MAX_TOKENS}}\n${withPrelude}`,
    lineOffset: 1,
  };
}

function adjustCodemodeStackLines(text: string, lineOffset: number): string {
  if (!lineOffset || typeof text !== "string") return text;
  return text.replace(/(\b(?:codemode\.js|<input>):)(\d+)/g, (full, prefix, rawLine) => {
    const line = Number(rawLine);
    if (!Number.isInteger(line) || line <= lineOffset) return full;
    return `${prefix}${line - lineOffset}`;
  });
}

function sliceUtf8Head(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf8");
}

function sliceUtf8Tail(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
  return buf.subarray(start).toString("utf8");
}

const QUICKJS_HEADER_RE = /^(Script (?:completed|failed)\nWall time [^\n]+\nOutput:\n)([\s\S]*)$/;

function formatCodemodeSectionsSummary(
  sections: CodemodeTextSection[],
  keptSet: Set<number>,
): string {
  if (sections.length < 2) return "";
  const formatEntry = (sec: CodemodeTextSection) => {
    const status = keptSet.has(sec.index) ? "kept" : "omitted";
    const keyPart = sec.sectionKey ? ` ${sec.sectionKey}` : "";
    const rangePart = sec.startLine && sec.endLine ? `L${sec.startLine}..${sec.endLine}, ` : "";
    return `${sec.label}${keyPart} [${rangePart}${formatEvidenceSize(sec.endByte - sec.startByte)} ${status}]`;
  };
  if (sections.length <= 24) return sections.map(formatEntry).join(", ");
  const head = sections.slice(0, 12).map(formatEntry).join(", ");
  const tail = sections.slice(-6).map(formatEntry).join(", ");
  return `${head}, … (${sections.length - 18} more) …, ${tail}`;
}

/** Intelligent <=22,000-token (~88,000-byte) structured Evidence cap.
 *  - Outputs <=22,000 tokens pass through 100% intact (preserving exact reference).
 *  - Oversized JSON outputs pack cleanly along array-item / object-key boundaries (zero mid-JSON cut),
 *    propagate complete:false, spill full redacted value to session Evidence store (0o700/0o600),
 *    and append a 3-line [evidence: ev_xxx | ...] manifest.
 *  - Oversized plain text preserves head+tail + Full output saved to + 3-line [evidence: ...] manifest. */
export function enforceCodemodeOutputCap(
  result: any,
  evidenceStore?: EvidenceStore,
  options: { hasBridge?: boolean } = {},
): any {
  if (!result || !Array.isArray(result.content)) return result;
  const textBlocks = result.content.filter((b: any) => b?.type === "text" && typeof b.text === "string");
  if (textBlocks.length === 0) return result;
  const rawMaxBytes = getCodemodeMaxOutputBytes();
  const maxTokens = Math.floor(rawMaxBytes / 4);
  const combined = textBlocks.map((b: any) => b.text).join("\n");
  const totalBytes = Buffer.byteLength(combined, "utf8");
  if (totalBytes <= rawMaxBytes) return result;
  // Reserve 64B headroom for the appended [cm-N#HASH · frame: cm:N] receipt block so total stays <= 42,000B.
  const maxBytes = Math.max(512, rawMaxBytes - 64);

  const store = evidenceStore ?? getEvidenceStore();
  const nonText = result.content.filter((b: any) => b?.type !== "text");

  // Detect structured JSON output (either bare JSON or QuickJS header + JSON body)
  const qjsMatch = QUICKJS_HEADER_RE.exec(combined);
  const header = qjsMatch ? qjsMatch[1]! : "";
  const body = qjsMatch ? qjsMatch[2]! : combined;
  const trimmedBody = body.trim();
  if ((trimmedBody.startsWith("{") && trimmedBody.endsWith("}")) || (trimmedBody.startsWith("[") && trimmedBody.endsWith("]"))) {
    try {
      const parsed = JSON.parse(trimmedBody);
      const meta = store.put(parsed, { label: "codemode-output" });
      const manifest = formatEvidenceManifest(meta, false, options);
      const overhead = Buffer.byteLength(header, "utf8") + Buffer.byteLength(manifest, "utf8") + 16;
      const jsonBudgetBytes = Math.max(512, maxBytes - overhead);
      const jsonBudgetTokens = Math.max(128, Math.floor(jsonBudgetBytes / 4));
      const projected = __jeito_project_return(parsed, meta.id);
      const attachOriginalKeyBytes = (obj: unknown): unknown => {
        if (!meta._keyBytes || !obj || typeof obj !== "object" || Array.isArray(obj)) return obj;
        return { ...(obj as Record<string, unknown>), _keyBytes: meta._keyBytes };
      };
      const projectedWithKb = attachOriginalKeyBytes(projected);
      const projectedJson = JSON.stringify(projectedWithKb);
      let packedJson: string;
      if (typeof projectedJson === "string" && Buffer.byteLength(projectedJson, "utf8") <= jsonBudgetBytes) {
        packedJson = projectedJson;
      } else {
        const packedVal = packValue(projected, jsonBudgetTokens);
        const packedWithKb = attachOriginalKeyBytes(packedVal);
        const candJson = JSON.stringify(packedWithKb);
        packedJson = typeof candJson === "string" && Buffer.byteLength(candJson, "utf8") <= jsonBudgetBytes
          ? candJson
          : JSON.stringify(packedVal);
      }
      const cappedText = `${header}${packedJson}\n\n${manifest}`;
      const updated = {
        ...result,
        content: [{ type: "text", text: cappedText }, ...nonText],
        details: {
          ...(result.details && typeof result.details === "object" ? result.details : {}),
          truncated: true,
          evidenceId: meta.id,
          evidencePath: meta.path,
        },
      };
      if (updated.structuredContent && typeof updated.structuredContent.output === "string"
        && Buffer.byteLength(updated.structuredContent.output, "utf8") > maxBytes) {
        updated.structuredContent = { ...updated.structuredContent, output: cappedText, truncated: true };
      }
      return updated;
    } catch {
      // Not valid JSON; fall through to text head+tail + Evidence spill.
    }
  }

  let meta: ReturnType<EvidenceStore["put"]> | undefined;
  try { meta = store.put(combined, { label: "codemode-output" }); } catch {}
  const parsedSections = parseCodemodeTextSections(combined);
  const headline = `…[codemode output firewall: truncated ${totalBytes} bytes (~${Math.ceil(totalBytes / 4)} tokens) to <=${maxTokens} tokens]…`;
  const spillLine = meta ? `\nFull output saved to: ${meta.path}\n${formatEvidenceManifest(meta, false, options)}` : "";
  let cappedText: string;
  if (parsedSections.sections.length >= 2) {
    const sectioned = truncateSectionedTextToBytes(combined, maxBytes, {
      evId: meta?.id,
      buildOmissionBlock: ({ omittedStart, omittedEnd, keptHead, keptTail, sections: allSections, evId }) => {
        const keptSet = new Set<number>([...keptHead.map(s => s.index), ...keptTail.map(s => s.index)]);
        const marker = formatSectionOmissionMarker(omittedStart, omittedEnd, evId);
        const summary = formatCodemodeSectionsSummary(allSections, keptSet);
        return `${marker}\n${headline}${spillLine}${summary ? `\nsections: ${summary}` : ""}`;
      },
    });
    if (sectioned !== null) {
      cappedText = sectioned;
    } else {
      const notice = `\n\n${headline}${spillLine}\n\n`;
      const finalBudget = Math.max(256, maxBytes - Buffer.byteLength(notice, "utf8"));
      const headBytes = Math.floor(finalBudget / 2);
      const tailBytes = finalBudget - headBytes;
      cappedText = `${sliceUtf8Head(combined, headBytes)}${notice}${sliceUtf8Tail(combined, tailBytes)}`;
    }
  } else {
    const notice = `\n\n${headline}${spillLine}\n\n`;
    const finalBudget = Math.max(256, maxBytes - Buffer.byteLength(notice, "utf8"));
    const headBytes = Math.floor(finalBudget / 2);
    const tailBytes = finalBudget - headBytes;
    cappedText = `${sliceUtf8Head(combined, headBytes)}${notice}${sliceUtf8Tail(combined, tailBytes)}`;
  }
  const updated = {
    ...result,
    content: [{ type: "text", text: cappedText }, ...nonText],
    details: {
      ...(result.details && typeof result.details === "object" ? result.details : {}),
      truncated: true,
      ...(meta ? { evidenceId: meta.id, evidencePath: meta.path } : {}),
    },
  };
  if (updated.structuredContent && typeof updated.structuredContent.output === "string"
    && Buffer.byteLength(updated.structuredContent.output, "utf8") > maxBytes) {
    updated.structuredContent = { ...updated.structuredContent, output: cappedText, truncated: true };
  }
  return updated;
}

const HYDRATE_LOG_MAX_BYTES = 8 * 1024 * 1024;

function hydrateSettledInterpreterResult(result: any): any {
  if (!result?.details?.truncated) return result;
  const logPath = result?.details?.logPath;
  if (typeof logPath !== "string" || !existsSync(logPath)) return result;
  try {
    const size = statSync(logPath).size;
    if (size <= 0 || size > HYDRATE_LOG_MAX_BYTES) return result;
    const fullOutput = readFileSync(logPath, "utf8");
    const firstText = Array.isArray(result.content)
      ? result.content.find((b: any) => b?.type === "text" && typeof b.text === "string")?.text ?? ""
      : "";
    const bannerIndex = firstText.indexOf("[Output preview:");
    const prefix = bannerIndex >= 0 ? firstText.slice(0, bannerIndex) : "";
    const fullText = `${prefix}${fullOutput}`;
    const nonText = Array.isArray(result.content) ? result.content.filter((b: any) => b?.type !== "text") : [];
    return {
      ...result,
      content: [{ type: "text", text: fullText }, ...nonText],
      details: { ...result.details, truncated: false, shownBytes: size, omittedBytes: 0 },
      ...(result.structuredContent ? { structuredContent: { ...result.structuredContent, output: fullOutput, truncated: false, shownBytes: size, omittedBytes: 0 } } : {}),
    };
  } catch {
    return result;
  }
}

function shellQuote(value: string): string {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

const CODEMODE_ACTIONS = new Set(["run", "show", "clone", "list"]);
type CodemodeAction = "run" | "show" | "clone" | "list";

function splitShellOptions(params: any): {
  background?: boolean;
  interpreter?: CodemodeInterpreter;
  data?: Record<string, unknown>;
  id?: string;
  action?: CodemodeAction[];
  cwd?: string;
  resume?: boolean;
  timeoutMs?: number;
  nativeParams: any;
} {
  if (params.background !== undefined && typeof params.background !== "boolean") throw new Error("background must be a boolean");
  if (params.resume !== undefined && typeof params.resume !== "boolean") throw new Error("resume must be a boolean");
  if (params.timeoutMs !== undefined && (typeof params.timeoutMs !== "number" || !Number.isFinite(params.timeoutMs) || params.timeoutMs <= 0)) {
    throw new Error("timeoutMs must be a positive number");
  }
  if (params.interpreter !== undefined && (typeof params.interpreter !== "string" || !INTERPRETERS.has(params.interpreter))) {
    throw new Error(`interpreter must be one of "v8", "quickjs", "node", or "python3"`);
  }
  if (params.data !== undefined && (params.data === null || typeof params.data !== "object" || Array.isArray(params.data))) {
    throw new Error("data must be a plain object");
  }
  if (params.id !== undefined && (typeof params.id !== "string" || !params.id.trim())) {
    throw new Error("id must be a non-empty string");
  }
  if (params.cwd !== undefined && (typeof params.cwd !== "string" || !params.cwd.trim())) {
    throw new Error("cwd must be a non-empty string");
  }
  let action: CodemodeAction[] | undefined;
  if (params.action !== undefined) {
    if (!Array.isArray(params.action)) throw new Error("action must be an array of 'run', 'show', 'clone', or 'list'");
    const deduped: CodemodeAction[] = [];
    for (const item of params.action) {
      if (typeof item !== "string" || !CODEMODE_ACTIONS.has(item)) {
        throw new Error(`Unknown codemode action ${String(item)}; use 'run', 'show', 'clone', or 'list'`);
      }
      if (!deduped.includes(item as CodemodeAction)) deduped.push(item as CodemodeAction);
    }
    action = deduped;
  }
  const cleanId = typeof params.id === "string" ? params.id.trim() : undefined;
  const cleanCwd = typeof params.cwd === "string" ? params.cwd.trim() : undefined;
  const { background, interpreter, data, id: _id, action: _action, cwd: _cwd, resume, timeoutMs, ...nativeParams } = params;
  const directive = typeof nativeParams.code === "string" ? BACKGROUND_DIRECTIVE.exec(nativeParams.code) : null;
  if (!directive) return { background, interpreter, data, id: cleanId, action, cwd: cleanCwd, resume, timeoutMs, nativeParams };
  if (background === false) throw new Error("Contradictory background:false and // @background; select one background policy");
  return { background: true, interpreter, data, id: cleanId, action, cwd: cleanCwd, resume, timeoutMs, nativeParams: { ...nativeParams, code: nativeParams.code.slice(directive[0].length) } };
}

function validateWorkbenchOptions(opts: {
  hasCode: boolean;
  id?: string;
  action?: CodemodeAction[];
  background?: boolean;
}): { effectiveActions: CodemodeAction[]; cloneSpec?: [string, string] } {
  const { hasCode, id, background } = opts;
  const hasId = typeof id === "string" && id.length > 0;
  const actions = opts.action ?? [];
  const wantsList = actions.includes("list");
  if (wantsList) {
    if (hasCode) throw new Error("action:['list'] cannot be combined with code");
    if (actions.length > 1) throw new Error("action:['list'] cannot be combined with run/show/clone");
    if (background === true) throw new Error("background requires action:['run']");
    return { effectiveActions: ["list"] };
  }
  if (!hasCode && !hasId) {
    throw new Error("Provide code for a new script, id for a saved cell, or action:['list']");
  }
  if (hasCode && hasId) {
    throw new Error("Provide code for a new script or id for a saved cell, not both");
  }
  if (actions.includes("run") && actions.includes("show")) {
    throw new Error("action cannot include both run and show; show never runs");
  }
  if (hasCode) {
    if (actions.some((a) => a !== "run")) {
      throw new Error("with code, only action:['run'] is accepted and it is optional");
    }
    return { effectiveActions: ["run"] };
  }
  const parts = String(id).split(":");
  if (parts.length > 2) throw new Error("Invalid id; clone form is old:new");
  const effectiveActions: CodemodeAction[] = actions.length > 0 ? actions : (parts.length === 2 ? [] : ["run"]);
  const wantsClone = effectiveActions.includes("clone");
  if (wantsClone !== (parts.length === 2)) {
    throw new Error("clone requires id:'old:new' and action:['clone']");
  }
  if (!effectiveActions.includes("run") && background === true) {
    throw new Error(`background requires action:['run']; retry with action:['run'] if you meant to execute ${id}.`);
  }
  return {
    effectiveActions,
    ...(wantsClone ? { cloneSpec: [parts[0]!.trim(), parts[1]!.trim()] as [string, string] } : {}),
  };
}

function lookupCellRecord(
  cellId: string,
  cellStore: CodemodeCellStore | undefined,
  session: any,
): CodemodeCellRecord | undefined {
  if (cellId === "_last") {
    const all = listAllCellRecords(cellStore, session);
    return all.length > 0 ? all[all.length - 1] : undefined;
  }
  const persisted = cellStore?.get(cellId);
  if (persisted) return persisted;
  const legacy = typeof session?.getCodemodeCell === "function" ? session.getCodemodeCell(cellId) : undefined;
  if (typeof legacy === "string") {
    return { id: cellId, code: legacy, interpreter: "quickjs", updatedAt: 0 };
  }
  return undefined;
}

function listAllCellRecords(cellStore: CodemodeCellStore | undefined, session: any): CodemodeCellRecord[] {
  const persisted = cellStore?.list() ?? [];
  const seen = new Set(persisted.map((c) => c.id));
  const merged = [...persisted];
  const legacyMap = session?.codemodeCells;
  if (legacyMap && typeof legacyMap.entries === "function") {
    for (const [id, code] of legacyMap.entries()) {
      if (typeof id === "string" && typeof code === "string" && !seen.has(id)) {
        seen.add(id);
        merged.push({ id, code, interpreter: "quickjs", updatedAt: 0 });
      }
    }
  }
  return merged;
}

function extractQuickJsFallbackJsonReturn(result: any): { ok: true; value: unknown } | { ok: false } {
  if (!result || typeof result !== "object") return { ok: false };
  if (result.structuredContent !== undefined) {
    const raw = JSON.stringify(result.structuredContent);
    if (typeof raw === "string" && Buffer.byteLength(raw, "utf8") <= CODEMODE_RETURN_STORE_MAX_BYTES) {
      return { ok: true, value: JSON.parse(raw) };
    }
  }
  if (!Array.isArray(result.content)) return { ok: false };
  const text = result.content.filter((b: any) => b?.type === "text" && typeof b.text === "string").map((b: any) => b.text).join("\n");
  const m = QUICKJS_HEADER_RE.exec(text);
  const body = m ? m[2]! : text;
  if (body.includes("==> text ")) return { ok: false };
  return tryParseJsonReturnValue(body);
}

function stripAnsiFromResult(result: any): any {
  if (!result || typeof result !== "object") return result;
  if (Array.isArray(result.content)) {
    for (const block of result.content) {
      if (block?.type === "text" && typeof block.text === "string") {
        block.text = stripAnsiSgr(block.text);
      }
    }
  }
  if (result.structuredContent && typeof result.structuredContent.output === "string") {
    result.structuredContent = { ...result.structuredContent, output: stripAnsiSgr(result.structuredContent.output) };
  }
  return result;
}

function toCodemodeFrameId(cellId: string): string {
  return cellId.startsWith("cm-") ? `cm:${cellId.slice(3)}` : `cm:${cellId}`;
}

function attachCellMetadata(
  result: any,
  cellId: string | undefined,
  wasPatched: boolean,
  evidenceStore?: EvidenceStore,
  userCode?: string,
  extraReceiptLines?: string[],
): any {
  if (!result || typeof result !== "object" || !cellId) return result;
  const frameId = toCodemodeFrameId(cellId);
  const cellHash = (result.details && typeof result.details === "object" && typeof result.details.cellHash === "string" && result.details.cellHash)
    ? result.details.cellHash
    : (typeof userCode === "string" ? computeCellHash(userCode) : undefined);
  if (result.details && typeof result.details === "object") {
    result.details.cellId = cellId;
    result.details.frameId = frameId;
    if (cellHash) result.details.cellHash = cellHash;
    if (wasPatched) {
      result.details.patched = true;
      result.details.usedPatchDirective = true;
    }
  } else {
    result.details = { cellId, frameId, ...(cellHash ? { cellHash } : {}), ...(wasPatched ? { patched: true, usedPatchDirective: true } : {}) };
  }
  if (evidenceStore && Array.isArray(result.content)) {
    try {
      const rawOut = result.content
        .filter((b: any) => b?.type === "text" && typeof b.text === "string")
        .map((b: any) => b.text)
        .join("\n");
      evidenceStore.record({
        kind: "tool",
        tool: "codemode",
        explicitId: frameId,
        aliases: ["cm:last", "last:codemode"],
        trust: "tool",
        payload: rawOut || "(no output)",
        ...(typeof userCode === "string" ? { inputText: userCode } : {}),
        ...(cellHash ? { inputHash: cellHash } : {}),
        ...(result.structuredContent !== undefined ? { structuredJson: result.structuredContent } : {}),
      });
    } catch {}
  }
  // Emit [cm-N#HASH · frame: cm:N] receipt on every settled codemode execution.
  // For QuickJS / shell-headed outputs (where content[0].text is NOT pure stdout/JSON), prepend on Line 1 so
  // trailing JSON & 3-line [evidence:] manifests remain completely intact. For bridged Node/Python stdout,
  // append as a separate content block so content[0].text remains pure stdout/JSON for strict parsers.
  const isPendingBgJob = Boolean(result.details?.status === "running" && result.details?.jobId);
  if (!isPendingBgJob && !result.isError && Array.isArray(result.content)) {
    const lineCount = typeof userCode === "string" ? userCode.split(/\r?\n/).length : 0;
    const lineCountPart = lineCount > 0 ? ` · ${lineCount}L` : "";
    const heapSummary = typeof result.details?.heapSummary === "string" ? result.details.heapSummary : undefined;
    const heapUpdatedCount = Array.isArray(result.details?.heapUpdatedNames) ? result.details.heapUpdatedNames.length : 0;
    const heapBindingsCount = typeof result.details?.heapBindingsCount === "number" ? result.details.heapBindingsCount : 0;
    const heapStaleTags: string[] = Array.isArray(result.details?.heapStaleTags)
      ? result.details.heapStaleTags.filter((s: unknown): s is string => typeof s === "string" && s.length > 0)
      : [];
    const showHeapFooter = result.details?.interpreter === "v8"
      && Boolean(heapSummary)
      && (heapUpdatedCount > 0 || heapBindingsCount > 0 || heapStaleTags.length > 0);
    const stalePart = heapStaleTags.length > 0
      ? ` ${heapStaleTags.map((s) => `[stale-frame: ${s} (note: await import() auto-reloads fresh disk bytes)]`).join(" ")}`
      : "";
    const heapAndIteratePart = showHeapFooter
      ? ` · heap: ${heapSummary}${stalePart} · iterate: // @patch ${cellId}`
      : "";
    const patchedPart = wasPatched ? " · patched" : "";
    if (wasPatched && result.details && typeof result.details === "object") {
      result.details.patched = true;
    }
    const baseReceipt = cellHash
      ? `[${cellId}#${cellHash}${lineCountPart}${patchedPart} · frame: ${frameId}${heapAndIteratePart}]`
      : `[${cellId}${lineCountPart}${patchedPart} · frame: ${frameId}${heapAndIteratePart}]`;
    const cleanExtra = Array.isArray(extraReceiptLines) ? extraReceiptLines.map((l) => l.trim()).filter(Boolean) : [];
    const receiptLine = baseReceipt;
    const fullReceipt = cleanExtra.length > 0 ? `${receiptLine}\n${cleanExtra.join("\n")}` : receiptLine;
    const alreadyHas = result.content.some((b: any) => b?.type === "text" && typeof b.text === "string" && b.text.includes(`frame: ${frameId}`));
    if (!alreadyHas) {
      const firstText = result.content.find((b: any) => b?.type === "text" && typeof b.text === "string");
      const hasQuickJsOrShellHeader = Boolean(
        firstText && (/^Script (?:completed|failed)\n/.test(firstText.text) || /^(?:bash|sh-\d+)\s*\|/.test(firstText.text)),
      );
      if (firstText && hasQuickJsOrShellHeader) {
        firstText.text = `${fullReceipt}\n${firstText.text}`;
      } else {
        result.content.push({ type: "text", text: fullReceipt });
      }
    }
  }
  return result;
}

function attachCapabilityMetadata(result: any, ledger: CapabilityLedger, callKey: string): any {
  const callCounts = ledger.getCallCounts(callKey);
  const sessionCounts = ledger.getSessionCounts();
  ledger.clearCall(callKey);
  if (!result || typeof result !== "object") return result;
  if (Object.keys(callCounts).length === 0 && Object.keys(sessionCounts).length === 0) return result;
  if (result.details && typeof result.details === "object") {
    result.details.capabilityCounts = callCounts;
    result.details.sessionCapabilityCounts = sessionCounts;
  } else {
    result.details = { capabilityCounts: callCounts, sessionCapabilityCounts: sessionCounts };
  }
  return result;
}

function findSelfJobId(session: any, ownedSignal: AbortSignal): string | undefined {
  const jobs = session?.codemodeJobs;
  if (!jobs || typeof jobs[Symbol.iterator] !== "function") return undefined;
  for (const job of jobs) {
    if (job?.controller?.signal === ownedSignal && typeof job.id === "string") {
      const trimmed = job.id.trim();
      if (trimmed) return trimmed;
    }
  }
  return undefined;
}

const INTERNAL_JEITO_RT_TOOL_DECL = Object.freeze({
  name: "__jeito_rt",
  label: "__jeito_rt",
  description: "Internal codemode runtime bridge.",
  parameters: {
    type: "object",
    properties: {
      op: { type: "string" },
      args: {},
    },
    required: ["op"],
  },
  outputSchema: { type: "object", additionalProperties: true },
});

const READ_ONLY_REPLAY_TOOLS = new Set([
  "read", "grep", "find", "ls", "refs", "diff",
  "docs_search", "web_search", "web_fetch", "context7_resolve", "context7_docs",
]);
const READ_ONLY_REPLAY_BRIDGE_OPS = new Set([
  "git_query", "gh_query", "fs.read", "fs.readLines", "fs.readJsonl", "fs.statBatch", "fs.readdir",
  "nav.find", "nav.ls", "nav.refs", "nav.docs_search", "tool.restoreStructured",
  "spill.get", "spill.slice", "spill.search", "spill.list",
  "frames.get", "frames.slice", "frames.search", "frames.list", "frames.last", "frames.pins",
  "delta.status", "delta.blame", "delta.notes", "delta.why", "delta.search", "delta.show", "delta.tree",
  "intent.why", "intent.spine", "intent.current",
]);
const READ_ONLY_REPLAY_BRIDGE_PREFIX_RE = /^(?:graph|code|docs|verify)\.[A-Za-z0-9_]+$/;

function isReadOnlyReplayBridgeOp(op: string): boolean {
  return READ_ONLY_REPLAY_BRIDGE_OPS.has(op) || READ_ONLY_REPLAY_BRIDGE_PREFIX_RE.test(op);
}

interface ReplayController {
  getCellId: () => string | undefined;
  resume: boolean;
  journal: CodemodeReplayJournal;
  nextCallIndex: () => number;
  onReplayed: () => void;
  getReplayedCount: () => number;
}

function prependReceipts(result: any, receipts: string[]): any {
  const clean = receipts.map((r) => r.trim()).filter(Boolean);
  if (clean.length === 0 || !result || !Array.isArray(result.content)) return result;
  const prefix = `${clean.join("\n")}\n`;
  const firstText = result.content.find((b: any) => b?.type === "text" && typeof b.text === "string");
  if (firstText) {
    firstText.text = `${prefix}${firstText.text}`;
  } else {
    result.content.unshift({ type: "text", text: clean.join("\n") });
  }
  return result;
}

function buildCodemodeExecContext(
  ctx: any,
  opts: { cwdOverride?: string; rootId: string; capabilityLedger: CapabilityLedger; session?: any; replay?: ReplayController; codemodeStateDir?: string; evidenceStore?: EvidenceStore; getSelfJobId?: () => string | undefined; lspCollector?: SubCallLspCollector; verifyCollector?: SubCallVerifyCollector },
): any {
  if (!ctx || typeof ctx !== "object") return ctx;
  const hasToolsProp = "tools" in ctx;
  const hasExecTool = typeof ctx.executeTool === "function";
  if (!opts.cwdOverride && !hasToolsProp && !(opts.replay && hasExecTool) && !(opts.getSelfJobId && hasExecTool) && !(opts.evidenceStore && hasExecTool)) {
    return ctx;
  }
  const descriptors = Object.getOwnPropertyDescriptors(ctx);
  if (opts.cwdOverride) {
    descriptors.cwd = { value: opts.cwdOverride, enumerable: true, configurable: true, writable: false };
  }
  descriptors.insideCodemode = { value: true, enumerable: true, configurable: true, writable: false };
  descriptors.__jeitoRootId = { value: opts.rootId, enumerable: false, configurable: true, writable: false };
  if (opts.codemodeStateDir) {
    descriptors.codemodeStateDir = { value: opts.codemodeStateDir, enumerable: false, configurable: true, writable: false };
  }
  if (hasToolsProp) {
    descriptors.tools = {
      enumerable: true,
      configurable: true,
      get() {
        const base = ctx.tools;
        if (!Array.isArray(base)) return base;
        if (base.some((t: any) => t?.name === "__jeito_rt")) return base;
        return [...base, INTERNAL_JEITO_RT_TOOL_DECL];
      },
    };
  }
  let rtSeq = 0;
  let execCtx: any;
  if (typeof ctx.executeTool === "function" || hasToolsProp) {
    descriptors.executeTool = {
      enumerable: true,
      configurable: true,
      value: async (name: string, args: any, callOpts: any = {}) => {
        const baseTools = hasToolsProp ? ctx.tools : undefined;
        if (name === "__jeito_rt") {
          const op = String(args?.op ?? "");
          if (op === "shell.jobs" && opts.getSelfJobId) {
            const errMsg = selfJobDeadlockError(args?.args, opts.getSelfJobId());
            if (errMsg) {
              return {
                toolCall: { id: `${opts.rootId}/self-job-${++rtSeq}`, name: "__jeito_rt", arguments: args ?? {} },
                result: { content: [{ type: "text", text: errMsg }], structuredContent: { ok: false, error: errMsg }, details: {}, isError: true },
                isError: true,
              };
            }
          }
          const capCheck = checkBridgeOpCapability(op, baseTools, args?.args);
          if (!capCheck.ok) {
            return {
              toolCall: { id: `${opts.rootId}/rt-${++rtSeq}`, name: "__jeito_rt", arguments: args ?? {} },
              result: {
                content: [{ type: "text", text: JSON.stringify(capCheck) }],
                structuredContent: capCheck,
                details: {},
              },
              isError: false,
            };
          }
          const runBridgeExec = async () => {
            const hasNativeRt = Array.isArray(baseTools) && baseTools.some((t: any) => t?.name === "__jeito_rt");
            if (hasNativeRt && !opts.cwdOverride && typeof ctx.executeTool === "function") {
              return ctx.executeTool(name, args, { ...callOpts, insideCodemode: true });
            }
            if (!getCodemodeBridge().has("git_query")) {
              registerShellBridgeOps({ session: opts.session });
            }
            const capName = op === "git_query" && args?.args?.action
              ? `git.${String(args.args.action).toLowerCase()}`
              : op === "gh_query" && args?.args?.action
                ? `gh.${String(args.args.action).toLowerCase()}`
                : op;
            if (opts.rootId && capName) opts.capabilityLedger.record(opts.rootId, capName);
            const handler = resolveBridgeHandler(getCodemodeBridge(), op);
            if (typeof handler !== "function") {
              const payload = { ok: false, error: `Bridge op '${op}' unavailable (ensure @alehdezp/codeweave-pi is loaded)` };
              return {
                toolCall: { id: `${opts.rootId}/rt-${++rtSeq}`, name: "__jeito_rt", arguments: args ?? {} },
                result: {
                  content: [{ type: "text", text: JSON.stringify(payload) }],
                  structuredContent: payload,
                  details: {},
                },
                isError: false,
              };
            }
            const raw = await handler(args?.args ?? {}, execCtx, callOpts?.signal);
            if (opts.lspCollector && op === "verify.lsp") {
              const rawErr = Boolean(raw && typeof raw === "object" && !Array.isArray(raw) && (raw as any).ok === false);
              opts.lspCollector.record(args?.args, raw, rawErr);
            }
            if (opts.verifyCollector) {
              opts.verifyCollector.recordBridgeOp(op, args?.args, raw);
            }
            if (raw && typeof raw === "object" && !Array.isArray(raw) && "__seen" in raw) {
              const { __seen, ...clean } = raw;
              return {
                toolCall: { id: `${opts.rootId}/rt-${++rtSeq}`, name: "__jeito_rt", arguments: args ?? {} },
                result: {
                  content: [{ type: "text", text: JSON.stringify(clean) }],
                  structuredContent: clean,
                  details: { seen: __seen },
                },
                isError: false,
              };
            }
            const payload = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : { ok: true, value: raw };
            return {
              toolCall: { id: `${opts.rootId}/rt-${++rtSeq}`, name: "__jeito_rt", arguments: args ?? {} },
              result: {
                content: [{ type: "text", text: JSON.stringify(payload) }],
                structuredContent: payload,
                details: {},
              },
              isError: false,
            };
          };
          if (opts.replay && isReadOnlyReplayBridgeOp(op)) {
            const replayCellId = opts.replay.getCellId();
            const callIndex = opts.replay.nextCallIndex();
            const keyName = `__jeito_rt:${op}`;
            const argsHash = hashToolArgs(args?.args ?? {});
            if (opts.replay.resume && replayCellId) {
              const hit = opts.replay.journal.lookup(replayCellId, callIndex, keyName, argsHash);
              if (hit.hit) {
                opts.replay.onReplayed();
                return hit.result;
              }
            }
            const res = await runBridgeExec();
            if (replayCellId && !res?.isError) {
              opts.replay.journal.record(replayCellId, { callIndex, toolName: keyName, argsHash, result: res });
            }
            return res;
          }
          return runBridgeExec();
        }
        if (name === "jobs" && opts.getSelfJobId) {
          const errMsg = selfJobDeadlockError(args, opts.getSelfJobId());
          if (errMsg) {
            return {
              toolCall: { id: `${opts.rootId}/self-job-${++rtSeq}`, name: "jobs", arguments: args ?? {} },
              result: {
                content: [{ type: "text", text: errMsg }],
                details: {},
                isError: true,
              },
              isError: true,
            };
          }
        }
        if (typeof ctx.executeTool !== "function") {
          throw new Error(`Host ctx.executeTool unavailable for tool '${name}'`);
        }
        const CWD_ACCEPTING_SUBTOOLS = new Set(["bash", "read", "grep", "find", "ls", "refs", "diff", "docs_search", "edit", "write", "lsp_validate"]);
        let forwardedArgs = args;
        if (opts.cwdOverride && CWD_ACCEPTING_SUBTOOLS.has(name) && args && typeof args === "object" && !Array.isArray(args)) {
          if (args.cwd === undefined) {
            forwardedArgs = { ...args, cwd: opts.cwdOverride };
          } else if (typeof args.cwd === "string" && args.cwd.trim() && !args.cwd.trim().startsWith("@lab") && !args.cwd.trim().startsWith("~") && !isAbsolute(args.cwd.trim())) {
            forwardedArgs = { ...args, cwd: resolve(opts.cwdOverride, args.cwd.trim()) };
          }
        }
        const forwardedOpts = opts.cwdOverride
          ? { ...callOpts, cwd: opts.cwdOverride, insideCodemode: true, ...(opts.rootId ? { parentToolCallId: opts.rootId } : {}) }
          : { ...callOpts, insideCodemode: true, ...(opts.rootId ? { parentToolCallId: opts.rootId } : {}) };
        const executeWithSubcallDepth = async (toolTarget: string) => {
          const SUBCALL_DEPTH_SYM = Symbol.for("pi.jeito.activeCodemodeSubcallDepth.v1");
          const gAny = globalThis as Record<symbol, any>;
          gAny[SUBCALL_DEPTH_SYM] = Number(gAny[SUBCALL_DEPTH_SYM] ?? 0) + 1;
          try {
            return await ctx.executeTool(toolTarget, forwardedArgs, forwardedOpts);
          } finally {
            gAny[SUBCALL_DEPTH_SYM] = Math.max(0, Number(gAny[SUBCALL_DEPTH_SYM] ?? 1) - 1);
          }
        };
        const SKIP_SUBCALL_FRAME_TOOLS = new Set(["codemode", "compress", "decompress", "acp_status", "search_context"]);
        const recordSubCallFrame = (toolName: string, callArgs: any, toolRes: any) => {
          if (!opts.evidenceStore || SKIP_SUBCALL_FRAME_TOOLS.has(toolName)) return;
          try {
            const sc = toolRes?.result?.structuredContent;
            const textOut = Array.isArray(toolRes?.result?.content)
              ? toolRes.result.content
                  .filter((b: any) => b?.type === "text" && typeof b.text === "string")
                  .map((b: any) => b.text)
                  .join("\n")
              : "";
            const output = typeof sc?.output === "string"
              ? sc.output
              : (typeof sc?.text === "string" && sc.text.length >= textOut.length ? sc.text : textOut);
            const inputSummary = typeof callArgs?.command === "string"
              ? callArgs.command
              : (typeof callArgs?.path === "string"
                  ? callArgs.path
                  : (typeof callArgs?.pattern === "string"
                      ? callArgs.pattern
                      : (typeof callArgs?.target === "string"
                          ? callArgs.target
                          : (typeof callArgs?.query === "string" ? callArgs.query : undefined))));
            const isWebUntrusted = toolName === "web_fetch" || toolName === "web_search" || toolName === "web_answer";
            const isErr = Boolean(toolRes?.isError || toolRes?.result?.isError);
            const aliases = [`last:${toolName}`];
            if (toolName === "bash" && typeof sc?.bodyId === "string" && /^sh-\d+$/i.test(sc.bodyId)) {
              aliases.push(sc.bodyId.toLowerCase());
            }
            const frameRec = opts.evidenceStore.record({
              kind: "tool",
              tool: toolName,
              aliases,
              trust: isWebUntrusted ? "untrusted_web" : "tool",
              payload: output || "(no output)",
              isError: isErr,
              ...(inputSummary ? { inputText: inputSummary } : {}),
              ...(sc !== undefined ? { structuredJson: sc } : {}),
            });
            if (frameRec?.id && sc && typeof sc === "object" && !Array.isArray(sc)) {
              try {
                Object.defineProperty(sc, "_frameId", {
                  value: frameRec.id,
                  enumerable: false,
                  configurable: true,
                });
              } catch {}
            }
          } catch {}
        };
        if (opts.replay && READ_ONLY_REPLAY_TOOLS.has(name)) {
          const replayCellId = opts.replay.getCellId();
          const callIndex = opts.replay.nextCallIndex();
          const argsHash = hashToolArgs(forwardedArgs ?? {});
          if (opts.replay.resume && replayCellId) {
            const hit = opts.replay.journal.lookup(replayCellId, callIndex, name, argsHash);
            if (hit.hit) {
              opts.replay.onReplayed();
              return hit.result;
            }
          }
          const res = await executeWithSubcallDepth(name);
          if (res?.result?.structuredContent) {
            recordLastStructuredPayload(name, forwardedArgs, res.result.structuredContent);
          }
          if (replayCellId && !res?.isError && !res?.result?.isError) {
            opts.replay.journal.record(replayCellId, { callIndex, toolName: name, argsHash, result: res });
          }
          recordSubCallFrame(name, forwardedArgs, res);
          return res;
        }
        const invokeHostWithTooltapAutoEnable = async (toolTarget: string) => {
          const tryUnlock = (errText: string): string | undefined => {
            if (!/^\s*Tool\s+\S+\s+not\s+found\b/i.test(errText)) return undefined;
            const ensureFn = (globalThis as any)[Symbol.for("pi.jeito.tooltap.ensureCallableForCodemode.v1")];
            if (typeof ensureFn !== "function") return undefined;
            const unlocked = ensureFn(toolTarget, ctx);
            if (unlocked?.ok && typeof unlocked.resolvedName === "string") return unlocked.resolvedName;
            if (unlocked && unlocked.ok === false && typeof unlocked.error === "string" && !/not\s+found/i.test(unlocked.error)) {
              throw new Error(unlocked.error);
            }
            return undefined;
          };
          try {
            const initial = await executeWithSubcallDepth(toolTarget);
            if (initial?.isError || initial?.result?.isError) {
              const initialTxt = Array.isArray(initial?.result?.content)
                ? initial.result.content.filter((b: any) => b?.type === "text" && typeof b.text === "string").map((b: any) => b.text).join("\n")
                : "";
              const resolvedName = tryUnlock(initialTxt);
              if (resolvedName) {
                return await executeWithSubcallDepth(resolvedName);
              }
            }
            return initial;
          } catch (execErr) {
            const msg = execErr instanceof Error ? execErr.message : String(execErr);
            const resolvedName = tryUnlock(msg);
            if (resolvedName) {
              return await ctx.executeTool(resolvedName, forwardedArgs, forwardedOpts);
            }
            throw execErr;
          }
        };
        const res = await invokeHostWithTooltapAutoEnable(name);
        if (res?.result?.structuredContent) {
          recordLastStructuredPayload(name, forwardedArgs, res.result.structuredContent);
        }
        if (opts.lspCollector && name === "lsp_validate") {
          opts.lspCollector.record(
            forwardedArgs,
            res?.result?.structuredContent,
            Boolean(res?.isError || res?.result?.isError),
            res?.result?.details,
          );
        }
        if (opts.verifyCollector) {
          opts.verifyCollector.recordTool(
            name,
            forwardedArgs,
            res?.result?.structuredContent,
            Boolean(res?.isError || res?.result?.isError),
          );
        }
        recordSubCallFrame(name, forwardedArgs, res);
        return res;
      },
    };
  }
  execCtx = Object.defineProperties(Object.create(Object.getPrototypeOf(ctx)), descriptors);
  return execCtx;
}

function prepareShellSource(params: any, session: any, cellStore?: CodemodeCellStore): {
  background?: boolean;
  interpreter?: CodemodeInterpreter;
  inheritedInterpreter?: CodemodeInterpreter;
  data?: Record<string, unknown>;
  inheritedData?: Record<string, unknown>;
  id?: string;
  action?: CodemodeAction[];
  cwd?: string;
  inheritedCwd?: string;
  resume?: boolean;
  timeoutMs?: number;
  nativeParams: any;
  wasPatched: boolean;
  patchTargetId?: string;
  touchedHunks?: TouchedPatchHunk[];
} {
  const normalized = normalizeCodemodeArgs(params) as any;
  const stripped = typeof normalized?.code === "string" ? { ...normalized, code: stripOuterFence(normalized.code) } : normalized;
  const { background, interpreter, data, id, action, cwd, resume, timeoutMs, nativeParams } = splitShellOptions(stripped);
  if (typeof nativeParams.code !== "string") {
    return { background, interpreter, data, id, action, cwd, resume, timeoutMs, nativeParams, wasPatched: false };
  }
  const patchTargetId = codemodePatchCellId(nativeParams.code);
  const wasPatched = patchTargetId !== null;
  const targetRecord = patchTargetId ? lookupCellRecord(patchTargetId, cellStore, session) : undefined;
  const lookupCode = (cellId: string) => lookupCellRecord(cellId, cellStore, session)?.code;
  const patchExpanded = expandCodemodePatchWithMeta(nativeParams.code, lookupCode);
  const patched = patchExpanded.code;
  const touchedHunks = patchExpanded.touchedHunks;
  const merged = expandCodemodeIncludes(patched, lookupCode);
  const isPythonPatched = (interpreter ?? targetRecord?.interpreter) === "python3";
  if (wasPatched && !isPythonPatched) {
    validatePatchedJsTsSyntax(merged, patchTargetId ?? "cm-cell", touchedHunks);
  }
  return merged === nativeParams.code
    ? {
      background,
      interpreter,
      inheritedInterpreter: targetRecord?.interpreter,
      data,
      inheritedData: targetRecord?.data,
      id,
      action,
      cwd,
      inheritedCwd: targetRecord?.cwd,
      resume,
      timeoutMs,
      nativeParams,
      wasPatched,
      ...(patchTargetId ? { patchTargetId } : {}),
      ...(touchedHunks.length > 0 ? { touchedHunks } : {}),
    }
    : {
      background,
      interpreter,
      inheritedInterpreter: targetRecord?.interpreter,
      data,
      inheritedData: targetRecord?.data,
      id,
      action,
      cwd,
      inheritedCwd: targetRecord?.cwd,
      resume,
      timeoutMs,
      nativeParams: { ...nativeParams, code: merged },
      wasPatched,
      ...(patchTargetId ? { patchTargetId } : {}),
      ...(touchedHunks.length > 0 ? { touchedHunks } : {}),
    };
}

const QUICKJS_NODE_BUILTIN_REF_RE = /(?:["'`])node:[a-z0-9_/-]+["'`]/i;
const QUICKJS_NODE_MODULE_ERR_RE = /\b(?:import|require|module|cannot\s+load|not\s+defined|unexpected\s+token)\b/i;
const QUICKJS_NODE_BUILTIN_GUIDANCE = 'QuickJS sandbox has no node:* built-ins — re-run with interpreter: "node" (exposes the same tools/read/grep/refs/fs/s1/spill/store/load globals plus native Node 24 ESM).';
const UNAWAITED_PROMISE_HINT = "Hint: receiver is an unawaited Promise — add 'await' before calling .map()/.replace()/.slice()";
const PLAYWRIGHT_TIMEOUT_HINT = "[Hint: prefer ego.snapshot() + ego.actSequence() + ego.inspect() over raw Playwright locators]";
const PROMISE_METHOD_ERR_RE = /\bTypeError\b[\s\S]*?\b(?:is not a function|not a function)\b/i;
const ASYNC_CALL_RE = /\b(?:spill|frames|tools|fs|s1|git|gh|graph|code|docs|verify|lib|web|delta)\.[A-Za-z_$][\w$]*\s*\(|\b(?:read|grep|find|ls|refs|diff|sh|batch)\s*\(/;
const RAW_LITERAL_OPEN_RE = /\br#*(?:'''|""")/;

function shouldAppendQuickJsNodeBuiltinGuidance(executedCode: string, errorText: string): boolean {
  if (QUICKJS_NODE_BUILTIN_REF_RE.test(executedCode)) return true;
  return /\bnode:[a-z0-9_/-]+/i.test(errorText) && QUICKJS_NODE_MODULE_ERR_RE.test(errorText);
}

const JEITO_PRELUDE_GLOBALS = new Set([
  "all", "batch", "read", "grep", "find", "ls", "refs", "diff", "docs_search",
  "edit", "write", "lsp_validate", "sh", "jobs", "fs", "git", "gh", "s", "s1",
  "frames", "spill", "refactor", "probe", "verify", "tx", "world", "lab",
  "ego", "ws", "visual", "web", "sessions", "intent", "lib", "store", "load",
  "pack", "shape", "trace", "patch", "sql", "html",
]);

function isUnawaitedAsyncVarError(executedCode: string, errorText: string): boolean {
  if (!PROMISE_METHOD_ERR_RE.test(errorText)) return false;
  const headline = errorText.split("\n", 1)[0] ?? "";
  const recvMatch = /\bTypeError:\s+([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?)\s+is not a function\b/.exec(headline);
  const rootIdent = recvMatch?.[1]?.split(".")[0];
  if (!rootIdent) return false;
  const asyncExprPattern = "(?:(?:spill|frames|tools|fs|s1|git|gh|graph|code|docs|verify|lib|web|delta)\\.[A-Za-z_$][\\w$]*|(?:read|grep|find|ls|refs|diff|sh|batch))\\s*\\(";
  const escaped = rootIdent.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:const|let|var)\\s+${escaped}\\s*=\\s*(?!await\\b)(?:${asyncExprPattern})`).test(executedCode);
}

export function buildShadowedGlobalHint(errorText: string, executedCode = ""): string | undefined {
  const headline = String(errorText ?? "").split("\n", 1)[0] ?? "";
  const m = /\bTypeError:\s+([A-Za-z_$][\w$]*)(?:\.[A-Za-z_$][\w$]*)?\s+is not a function\b/.exec(headline);
  const root = m?.[1];
  if (root === "tools" && /\bTypeError:\s+tools\s+is not a function\b/.test(headline)) {
    return "Hint: inside V8 codemode call await tools.<toolName>({ ...args }) as a method (e.g. await tools.pi_loaded_tools({})), or pass interpreter: 'node' where tools({ request, arguments }) is also callable.";
  }
  if (!root || !JEITO_PRELUDE_GLOBALS.has(root)) return undefined;
  if (executedCode && isUnawaitedAsyncVarError(executedCode, headline)) return undefined;
  const alt = root === "all" ? "Promise.all([...])" : `tools.${root}(...)`;
  return `Hint: top-level binding '${root}' shadowed jeito's global '${root}' in the persistent V8 heap — rename the variable or call ${alt}.`;
}

function shouldAppendUnawaitedPromiseHint(executedCode: string, errorText: string): boolean {
  if (errorText.includes("Hint: receiver is an unawaited Promise")) return false;
  if (!PROMISE_METHOD_ERR_RE.test(errorText)) return false;
  const headline = errorText.split("\n", 1)[0] ?? "";
  if (buildShadowedGlobalHint(headline, executedCode)) return false;
  // Check ONLY the error headline (never internal stack frames like `at new Promise (<anonymous>)` in node:inspector)
  if (/\bPromise\b/.test(headline) || /\[object Promise\]/.test(headline)) return true;
  const asyncExprPattern = "(?:(?:spill|frames|tools|fs|s1|git|gh|graph|code|docs|verify|lib|web|delta)\\.[A-Za-z_$][\\w$]*|(?:read|grep|find|ls|refs|diff|sh|batch))\\s*\\(";
  // 1. Collect variables assigned from genuinely UNAWAITED async calls (not preceded by `await`)
  const unawaitedVars = new Set<string>();
  const assignRe = new RegExp(`(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*(?!await\\b)(?:${asyncExprPattern})`, "g");
  let m: RegExpExecArray | null;
  while ((m = assignRe.exec(executedCode)) !== null) {
    if (m[1]) unawaitedVars.add(m[1]);
  }
  // 2. Check for direct unawaited inline chaining like `spill.get("x").replace(...)` or `(read("x")).slice(...)`
  const directChainRe = new RegExp(`(?<!await\\s+)(?:${asyncExprPattern}[^;\\n]*?\\)\\s*\\.(?:map|filter|replace|replaceAll|slice|split|match|matchAll|trim|forEach|reduce|startsWith|endsWith|includes)\\s*\\()`);
  const hasDirectUnawaitedChain = directChainRe.test(executedCode);
  if (unawaitedVars.size === 0 && !hasDirectUnawaitedChain) return false;

  // 3. If V8/Node named the failing receiver (`TypeError: foo.bar is not a function`), verify `foo` is actually an unawaited Promise var
  const recvMatch = /\bTypeError:\s+([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?)\s+is not a function\b/.exec(errorText);
  if (recvMatch && recvMatch[1]) {
    const parts = recvMatch[1].split(".");
    const rootIdent = parts[0]!;
    if (parts.length >= 2) {
      if (unawaitedVars.has(rootIdent)) return true;
      return hasDirectUnawaitedChain && rootIdent === "undefined" ? false : false;
    }
  }
  // 4. QuickJS / anonymous intermediate value: verify an unawaited var or inline chain actually has a chained method call
  if (hasDirectUnawaitedChain) return true;
  for (const v of unawaitedVars) {
    const escaped = v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`\\b${escaped}\\s*\\.(?:map|filter|replace|replaceAll|slice|split|match|matchAll|trim|forEach|reduce|startsWith|endsWith|includes)\\s*\\(`).test(executedCode)) {
      return true;
    }
  }
  return false;
}

function buildRawLiteralEarlyCloseHint(executedCode: string, errorText: string): string | undefined {
  if (!RAW_LITERAL_OPEN_RE.test(executedCode)) return undefined;
  if (!/\bSyntaxError\b|Unexpected|Invalid or unexpected token|Unterminated/i.test(errorText)) return undefined;
  const lineMatch = /(?:cm-exec-[^:\s)]+:(\d+)|(?:codemode\.js|<input>):(\d+)|\bopened at line (\d+)\b)/.exec(errorText);
  const parsedLine = lineMatch ? Number(lineMatch[1] ?? lineMatch[2] ?? lineMatch[3]) : undefined;
  let hintLine = parsedLine && Number.isFinite(parsedLine) && parsedLine > 0 ? parsedLine : undefined;
  if (!hintLine) {
    try {
      const transpiled = transpileCodemodeRawLiterals(executedCode);
      const astInfo = analyzeNodeTopLevelSyntax(transpiled);
      if (astInfo.parseErrorLine) hintLine = astInfo.parseErrorLine;
    } catch {}
  }
  return `[Hint: raw literal closed early around line ${hintLine ?? 1} — wrap with more hashes r##'''...'''## or pass large text via codemode({ data })]`;
}

function shouldAppendPlaywrightTimeoutHint(executedCode: string, errorText: string): boolean {
  if (!/\bplaywright\b/i.test(executedCode)) return false;
  return /\bTimeoutError\b|locator\.|waiting for locator/i.test(errorText);
}

function enrichCodemodeFailure(
  session: any,
  executedCode: string,
  result: any,
  lineOffset = 0,
  existingCellId?: string,
  options: { isQuickJs?: boolean; cellStore?: CodemodeCellStore; evidenceStore?: EvidenceStore; interpreter?: CodemodeInterpreter; cwd?: string; data?: Record<string, unknown>; sessionId?: string; wasPatched?: boolean } = {},
): any {
  if (typeof executedCode !== "string" || !Array.isArray(result?.content)) return result;
  let cellId = existingCellId;
  if (!cellId) {
    if (options.cellStore) {
      const rec = options.cellStore.save(executedCode, {
        interpreter: options.interpreter ?? "quickjs",
        cwd: options.cwd,
        data: options.data,
        ok: false,
        isTakenId: (candidate) => typeof session?.getCodemodeCell === "function" && session.getCodemodeCell(candidate) !== undefined,
      });
      cellId = rec.id;
      if (typeof session?.saveCodemodeCell === "function") session.saveCodemodeCell(executedCode, cellId);
    } else if (typeof session?.saveCodemodeCell === "function") {
      cellId = session.saveCodemodeCell(executedCode);
    }
  } else {
    options.cellStore?.markOutcome(cellId, false);
  }
  if (!cellId) return result;
  const frameId = toCodemodeFrameId(cellId);
  const cellHash = computeCellHash(executedCode);
  if (result.details && typeof result.details === "object") {
    result.details.cellId = cellId;
    result.details.cellHash = cellHash;
    result.details.frameId = frameId;
    if (options.wasPatched) {
      result.details.patched = true;
      result.details.usedPatchDirective = true;
    }
  } else {
    result.details = {
      cellId,
      cellHash,
      frameId,
      ...(options.wasPatched ? { patched: true, usedPatchDirective: true } : {}),
    };
  }
  const adjustedContent = result.content.map((block: any) => {
    if (block?.type === "text" && typeof block.text === "string") {
      const shifted = lineOffset > 0 ? adjustCodemodeStackLines(block.text, lineOffset) : block.text;
      return { ...block, text: clipLongErrorSourceLines(shifted) };
    }
    return block;
  });
  const errorText = adjustedContent.filter((block: any) => block?.type === "text").map((block: any) => block?.text ?? "").join("\n");
  const wantsNodeHint = Boolean(options.isQuickJs) && shouldAppendQuickJsNodeBuiltinGuidance(executedCode, errorText);
  const shadowedGlobalHint = buildShadowedGlobalHint(errorText, executedCode);
  const wantsPromiseHint = shouldAppendUnawaitedPromiseHint(executedCode, errorText);
  const rawLiteralHint = buildRawLiteralEarlyCloseHint(executedCode, errorText);
  const wantsPlaywrightHint = shouldAppendPlaywrightTimeoutHint(executedCode, errorText);
  if (wantsNodeHint) {
    result.details.errorKind = "quickjs_node_builtin";
  }
  const hints: string[] = [];
  if (wantsNodeHint) hints.push(QUICKJS_NODE_BUILTIN_GUIDANCE);
  if (shadowedGlobalHint) hints.push(shadowedGlobalHint);
  if (wantsPromiseHint) hints.push(UNAWAITED_PROMISE_HINT);
  if (rawLiteralHint) hints.push(rawLiteralHint);
  if (wantsPlaywrightHint) hints.push(PLAYWRIGHT_TIMEOUT_HINT);
  const hintPrefix = hints.length > 0 ? `\n\n${hints.join("\n")}` : "";
  const lineCountPart = `${String(executedCode).split(/\r?\n/).length}L`;
  let failureContextBlock = "";
  const authorityBridge = (globalThis as any)[Symbol.for("pi.agent.jeito.snapshotAuthority.v1")];
  if (typeof authorityBridge?.extractAndRecordFailureContext === "function" && !errorText.includes("[failure-context]")) {
    try {
      const extracted = authorityBridge.extractAndRecordFailureContext(
        errorText,
        options.cwd ?? process.cwd(),
        { sessionId: options.sessionId },
      );
      if (extracted && Array.isArray(extracted.failureContext) && extracted.failureContext.length > 0) {
        failureContextBlock = `\n\n${extracted.text}`;
        result.details.failureContext = extracted.failureContext;
        if (Array.isArray(extracted.seen) && extracted.seen.length > 0) {
          result.details.seen = extracted.seen;
        }
      }
    } catch {}
  }
  const footer = `${hintPrefix}${failureContextBlock}\n\n${buildFailureFooter(cellId, executedCode, errorText)}\n[${cellId}#${cellHash} · ${lineCountPart} · frame: ${frameId}]`;
  result.content = [...adjustedContent, { type: "text", text: footer }];
  if (options.evidenceStore) {
    try {
      options.evidenceStore.record({
        kind: "tool",
        tool: "codemode",
        explicitId: frameId,
        aliases: ["cm:last", "last:codemode"],
        trust: "tool",
        payload: `${errorText}${footer}`,
      });
    } catch {}
  }
  return result;
}

function enrichThrownCodemodeFailure(
  session: any,
  executedCode: string,
  error: unknown,
  lineOffset = 0,
  existingCellId?: string,
  options: { isQuickJs?: boolean; cellStore?: CodemodeCellStore; evidenceStore?: EvidenceStore; interpreter?: CodemodeInterpreter; cwd?: string; data?: Record<string, unknown> } = {},
): unknown {
  if (typeof executedCode !== "string" || !(error instanceof Error)) return error;
  let cellId = existingCellId;
  if (!cellId) {
    if (options.cellStore) {
      const rec = options.cellStore.save(executedCode, {
        interpreter: options.interpreter ?? "quickjs",
        cwd: options.cwd,
        data: options.data,
        ok: false,
        isTakenId: (candidate) => typeof session?.getCodemodeCell === "function" && session.getCodemodeCell(candidate) !== undefined,
      });
      cellId = rec.id;
      if (typeof session?.saveCodemodeCell === "function") session.saveCodemodeCell(executedCode, cellId);
    } else if (typeof session?.saveCodemodeCell === "function") {
      cellId = session.saveCodemodeCell(executedCode);
    }
  } else {
    options.cellStore?.markOutcome(cellId, false);
  }
  if (!cellId) return error;
  const adjustedMessage = clipLongErrorSourceLines(adjustCodemodeStackLines(error.message, lineOffset));
  const wantsNodeHint = Boolean(options.isQuickJs) && shouldAppendQuickJsNodeBuiltinGuidance(executedCode, adjustedMessage);
  const wantsPromiseHint = shouldAppendUnawaitedPromiseHint(executedCode, adjustedMessage);
  const rawLiteralHint = buildRawLiteralEarlyCloseHint(executedCode, adjustedMessage);
  const wantsPlaywrightHint = shouldAppendPlaywrightTimeoutHint(executedCode, adjustedMessage);
  const hints: string[] = [];
  if (wantsNodeHint) hints.push(QUICKJS_NODE_BUILTIN_GUIDANCE);
  if (wantsPromiseHint) hints.push(UNAWAITED_PROMISE_HINT);
  if (rawLiteralHint) hints.push(rawLiteralHint);
  if (wantsPlaywrightHint) hints.push(PLAYWRIGHT_TIMEOUT_HINT);
  const hintPrefix = hints.length > 0 ? `\n\n${hints.join("\n")}` : "";
  return new Error(`${adjustedMessage}${hintPrefix}\n\n${buildFailureFooter(cellId, executedCode, adjustedMessage)}`, { cause: error });
}

const CODEMODE_TOP_LEVEL_TOOL_GLOBALS = [
  "read", "grep", "find", "ls", "refs", "diff", "docs_search", "edit", "write", "lsp_validate", "jobs",
] as const;

function formatCodemodeDescription(nativeDescription: string, excludedTools?: readonly string[]): string {
  let header = buildCodemodeHeader();
  const excludedList = Array.isArray(excludedTools) ? [...new Set(excludedTools.map(String).filter(Boolean))] : [];
  if (excludedList.length > 0) {
    for (const ex of excludedList) {
      const escaped = ex.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      header = header
        .replace(new RegExp("`" + escaped + "`,\\s*", "g"), "")
        .replace(new RegExp(",\\s*`" + escaped + "`", "g"), "");
    }
    header = `${header} (Excluded by policy in this session: ${excludedList.join(", ")}.)`;
  }
  const textbook = buildCodemodeTextbook();
  const base = PI_MISLEADING_HEADER_RE.test(nativeDescription)
    ? nativeDescription.replace(PI_MISLEADING_HEADER_RE, header)
    : nativeDescription;
  return `${base}\n\n${textbook}\n\n${continuationInstructions}`;
}

const { PRELUDE_TOOL_RE, BRIDGE_NS_RE, FS_BRIDGE_RE } = buildOrganPreludeRegexes();
const NAV_FALLBACK_VERB_RE = /(?<![.$\w])(?:find|ls|refs|docs_search|lsp_validate|jobs)\s*\(/;
const TX_NS_RE = /\btx\s*\./;
const STORE_GLOBAL_RE = /(?<![.$\w])(?:store|load)\s*\(|(?<![.$\w])\$last\b/;
const SHORTHAND_VERB_RE: Array<[RegExp, string]> = [
  [/(?<![.$\w])read\s*\(/, "read"],
  [/(?<![.$\w])grep\s*\(/, "grep"],
  [/(?<![.$\w])find\s*\(/, "find"],
  [/(?<![.$\w])ls\s*\(/, "ls"],
  [/(?<![.$\w])refs\s*\(/, "refs"],
  [/(?<![.$\w])docs_search\s*\(/, "docs_search"],
  [/(?<![.$\w])diff\s*\(/, "diff"],
  [/(?<![.$\w])edit\s*\(/, "edit"],
  [/(?<![.$\w])write\s*\(/, "write"],
  [/(?<![.$\w])lsp_validate\s*\(/, "lsp_validate"],
  [/(?<![.$\w])jobs\s*\(/, "jobs"],
  [/(?<![.$\w])sh\s*\(|\bsh\s*\.\s*run\s*\(/, "bash"],
  [/\bsh\s*\.\s*jobs\s*\(/, "jobs"],
];
/** Compose the native definition, without copying Pi's implementation or metadata. */
export function createCodemodeAdapter(native: any, session: any, options: {
  retainRoot?: (id: string) => void;
  releaseRoot?: (id: string) => void;
  foregroundWaitSeconds?: number;
  sessionKey?: string;
  capabilityLedger?: CapabilityLedger;
  getRegisteredTools?: () => unknown;
  getActiveTools?: () => unknown;
  defaultInterpreter?: CodemodeInterpreter;
  getReplClient?: (ctx?: any, replOpts?: { cwd?: string; readOnly?: boolean; allowedReadRoots?: string[] }) => V8ReplClient;
} = {}): any {
  if (native?.name !== "codemode" || typeof native.execute !== "function" || native.parameters?.type !== "object" || native.parameters?.properties?.code?.type !== "string") {
    throw new Error("Installed native codemode definition is incompatible with the Shell adapter; keep the predecessor and verify the SDK contract");
  }
  if (Object.hasOwn(native.parameters.properties, "background")) throw new Error("Native codemode now owns background; verify its semantics before decorating it");
  const hasExplicitSessionKey = Boolean(options.sessionKey);
  const fallbackSessionKey = options.sessionKey || `cm_${randomUUID().slice(0, 10)}`;
  const capabilityLedger = options.capabilityLedger ?? new CapabilityLedger();
  let lastCellStore: CodemodeCellStore | undefined;
  const ownReplClients = new Map<string, V8ReplClient>();
  const announcedWsLibsCwds = new Set<string>();
  const safeSessionId = (c: any): string | undefined => {
    try {
      return typeof c?.sessionManager?.getSessionId === "function" ? c.sessionManager.getSessionId() : undefined;
    } catch {
      return undefined;
    }
  };
  const recentCellGramsBySession = new Map<string, Array<{ id: string; grams: Set<string> }>>();
  const extractCode3Grams = (code: string): Set<string> => {
    const cleaned = String(code ?? "")
      .replace(/\/\/.*$/gm, "")
      .replace(/^\s*#.*$/gm, "")
      .replace(/\s+/g, " ")
      .trim();
    const tokens = cleaned.split(/[^A-Za-z0-9_]+/).filter(Boolean);
    const grams = new Set<string>();
    for (let i = 0; i + 2 < tokens.length; i += 1) {
      grams.add(`${tokens[i]} ${tokens[i + 1]} ${tokens[i + 2]}`);
    }
    return grams;
  };
  const jaccard3Grams = (a: ReadonlySet<string>, b: ReadonlySet<string>): number => {
    if (a.size === 0 || b.size === 0) return 0;
    let inter = 0;
    const [small, large] = a.size <= b.size ? [a, b] : [b, a];
    for (const g of small) if (large.has(g)) inter += 1;
    const union = a.size + b.size - inter;
    return union > 0 ? inter / union : 0;
  };
  const maybeReusableHelperHint = (
    sessKey: string,
    code: unknown,
    cellId: string | undefined,
    wasPatchedCell: boolean,
    isReplayId: boolean,
  ): string | undefined => {
    if (wasPatchedCell || isReplayId || typeof code !== "string" || !cellId) return undefined;
    const lines = code.split(/\r?\n/).length;
    if (lines < 15) return undefined;
    const grams = extractCode3Grams(code);
    if (grams.size < 6) return undefined;
    let list = recentCellGramsBySession.get(sessKey);
    if (!list) {
      list = [];
      if (recentCellGramsBySession.size >= 32) {
        const oldest = recentCellGramsBySession.keys().next().value;
        if (oldest !== undefined) recentCellGramsBySession.delete(oldest);
      }
      recentCellGramsBySession.set(sessKey, list);
    }
    let bestSim = 0;
    let bestId = "";
    for (const prev of list) {
      if (prev.id === cellId) continue;
      const sim = jaccard3Grams(grams, prev.grams);
      if (sim > bestSim) {
        bestSim = sim;
        bestId = prev.id;
      }
    }
    list.push({ id: cellId, grams });
    if (list.length > 8) list.shift();
    if (bestSim >= 0.75 && bestId) {
      const pct = Math.round(bestSim * 100);
      return `[Helper tip: ${pct}% similar to ${bestId} — bind a parameterized function like \`const runCheck = async (x) => ...\` on the live V8 heap so follow-ups take 1 line (prioritize clarity & quality first; never shrink code if quality drops).]`;
    }
    return undefined;
  };
  let lastExcludedFromLoadout: string[] = [];
  const extractToolNameList = (raw: unknown): string[] => {
    if (!Array.isArray(raw)) return [];
    const out: string[] = [];
    for (const item of raw) {
      const name = typeof item === "string" ? item.trim() : (item && typeof item === "object" && typeof (item as any).name === "string" ? String((item as any).name).trim() : "");
      if (name) out.push(name);
    }
    return out;
  };
  const resolveExcludedTools = (ctx?: any, loadoutCallable?: unknown): string[] => {
    const explicit = extractToolNameList(ctx?.excludedTools);
    const registered = extractToolNameList(options.getRegisteredTools?.());
    const active = extractToolNameList(options.getActiveTools?.());
    const callable = extractToolNameList(loadoutCallable);
    const excluded = new Set<string>(explicit);
    const topSet = new Set<string>(CODEMODE_TOP_LEVEL_TOOL_GLOBALS);
    if (callable.length > 0) {
      const callSet = new Set(callable);
      const universe = registered.length > 0 ? registered : [...CODEMODE_TOP_LEVEL_TOOL_GLOBALS];
      for (const name of universe) {
        if (topSet.has(name) && !callSet.has(name)) excluded.add(name);
      }
    } else if (active.length > 0 && registered.length > 0) {
      const activeSet = new Set(active);
      for (const name of registered) {
        if (topSet.has(name) && !activeSet.has(name)) excluded.add(name);
      }
    } else if (lastExcludedFromLoadout.length > 0) {
      for (const name of lastExcludedFromLoadout) excluded.add(name);
    }
    return [...excluded];
  };
  registerUserLibDispatcher(() => getSharedLibStore());
  const activeQuickJsRuns = new Map<string, { cellId: string; sharedStore: CodemodeSharedStore; hasCaptured: boolean; flushedNbVars?: Record<string, unknown> }>();
  let latestQuickJsRun: { cellId: string; sharedStore: CodemodeSharedStore; hasCaptured: boolean; flushedNbVars?: Record<string, unknown> } | undefined;

  const resolveCellStore = (ctx?: any): CodemodeCellStore => {
    if (ctx !== undefined) {
      const store = getCodemodeCellStore(session, ctx, fallbackSessionKey, { explicitFallbackKey: hasExplicitSessionKey });
      lastCellStore = store;
      return store;
    }
    return lastCellStore ?? getCodemodeCellStore(session, undefined, fallbackSessionKey, { explicitFallbackKey: hasExplicitSessionKey });
  };
  const resolveSharedStore = (ctx?: any): CodemodeSharedStore =>
    getSharedCodemodeStore(session, ctx, fallbackSessionKey, { explicitFallbackKey: hasExplicitSessionKey });
  const resolveReplayJournal = (ctx?: any): CodemodeReplayJournal =>
    getCodemodeReplayJournal(session, ctx, fallbackSessionKey, { explicitFallbackKey: hasExplicitSessionKey });

  const runSavedCodemodeCellById = async (
    cellId: string,
    runOpts: { cwd?: string; ctx?: any; signal?: AbortSignal },
  ): Promise<any> => {
    const callId = `edit_cell_${randomUUID().slice(0, 8)}`;
    return await adapterTool.execute(
      callId,
      { id: cellId, action: ["run"], ...(runOpts.cwd ? { cwd: runOpts.cwd } : {}) },
      runOpts.signal,
      undefined,
      runOpts.ctx,
    );
  };

  const saveNewCell = (
    cellStore: CodemodeCellStore,
    code: string,
    interp: CodemodeInterpreter,
    cellCwd?: string,
    cellData?: Record<string, unknown>,
  ): string => {
    const rec = cellStore.save(code, {
      interpreter: interp,
      cwd: cellCwd,
      data: cellData,
      isTakenId: (candidate) => typeof session?.getCodemodeCell === "function" && session.getCodemodeCell(candidate) !== undefined,
    });
    if (typeof session?.saveCodemodeCell === "function") {
      session.saveCodemodeCell(code, rec.id);
    }
    return rec.id;
  };

  const baseRequired = Array.isArray(native.parameters.required)
    ? native.parameters.required.filter((k: string) => k !== "code")
    : undefined;
  const parameters: any = {
    ...native.parameters,
    properties: {
      ...native.parameters.properties,
      id: {
        type: "string",
        description: "Saved codemode cell id like cm-3, or clone form old:new such as cm-3:cm-copy. Use with action (defaults to ['run'] when code is omitted).",
      },
      action: {
        type: "array",
        items: { type: "string", enum: ["run", "show", "clone", "list"] },
        description: "Actions for saved codemode cells. 'list' lists saved cm-N cells; 'show' prints numbered 1..K source (ready for // @patch cm-N) and never runs; 'clone' copies old:new before an optional 'run'; 'run' re-executes a saved cell. run and show are mutually exclusive.",
      },
      background: {
        type: "boolean",
        description: "Return a script job immediately. Omitted/false waits 60 seconds, then continues unfinished work as a job; neither wait kills execution.",
      },
      interpreter: {
        type: "string",
        enum: ["v8", "quickjs", "node", "python3"],
        description: "Execution runtime: v8 (persistent Node 24 V8 replMode:true worker with live heap, resilient .tsx/.css/tsconfig loader, probe.*/verify.*/tx.*/frames.*/spill.*/ego.*/s1.*/Pipe, ShapeDigest v2), node (Node 24), quickjs (sandboxed QuickJS), or python3 (`builtins.jeito` / `import jeito`). Output is bounded to <=10,500 tokens (~42,000 bytes) with structural Evidence packing.",
      },
      timeoutMs: {
        type: "number",
        description: "Optional execution timeout override in milliseconds (overrides // @options timeout_ms when running or re-running a saved cell).",
      },
      data: {
        type: "object",
        additionalProperties: true,
        description: "Optional structured JSON object exposed as frozen `globalThis.data` in QuickJS/Node, `jeito.data` in Python 3, or as a JSON file path in `process.env.JEITO_DATA_PATH` / `os.environ['JEITO_DATA_PATH']`.",
      },
      cwd: {
        type: "string",
        description: "Optional working directory (absolute or relative to the workspace cwd). Verified to exist; inherited by // @patch and propagated to Node/Python spawn, git/gh/fs helpers, and nested tool calls without calling process.chdir().",
      },
      resume: {
        type: "boolean",
        description: "When true with id:'cm-N' and action:['run'], replays previously completed read-only tool calls from the cell's durable replay journal instead of re-executing them.",
      },
    },
  };
  if (baseRequired) {
    if (baseRequired.length > 0) parameters.required = baseRequired;
    else delete parameters.required;
  }
  // Native MCP distinguishes its evaluator by schema identity. Preserve provenance
  // without mutating the shared native schema or serializing a private reference.
  Object.defineProperty(parameters, Symbol.for("pi.agent.codemode.nativeParameters.v1"), { value: native.parameters });
  const PATCH_META_SYM = Symbol.for("pi.agent.codemode.patchMeta.v1");
  type CarriedPatchMeta = {
    patchTargetId?: string;
    inheritedInterpreter?: CodemodeInterpreter;
    inheritedCwd?: string;
    inheritedData?: Record<string, unknown>;
    at: number;
  };
  const pendingPatchMetaByHash = new Map<string, CarriedPatchMeta>();
  const recordCarriedPatchMeta = (targetObj: Record<string, unknown>, meta: CarriedPatchMeta) => {
    Object.defineProperty(targetObj, PATCH_META_SYM, {
      value: meta,
      enumerable: false,
      configurable: true,
    });
    if (typeof targetObj.code === "string") {
      const hash = computeCellHash(targetObj.code);
      pendingPatchMetaByHash.set(hash, meta);
      if (pendingPatchMetaByHash.size > 32) {
        const oldestKey = pendingPatchMetaByHash.keys().next().value;
        if (oldestKey !== undefined) pendingPatchMetaByHash.delete(oldestKey);
      }
    }
  };
  const consumeCarriedPatchMeta = (paramsObj: any, codeText: unknown): CarriedPatchMeta | undefined => {
    const direct = paramsObj && typeof paramsObj === "object" ? (paramsObj as any)[PATCH_META_SYM] as CarriedPatchMeta | undefined : undefined;
    if (typeof codeText === "string") {
      const hash = computeCellHash(codeText);
      const fromMap = pendingPatchMetaByHash.get(hash);
      if (fromMap) pendingPatchMetaByHash.delete(hash);
      if (direct) return direct;
      if (fromMap && Date.now() - fromMap.at < 60_000) return fromMap;
    }
    return direct;
  };
  const adapterTool: any = {
    ...native,
    description: formatCodemodeDescription(native.description),
    parameters,
    prepareArguments(args: any) {
      if (!args || typeof args !== "object") return native.prepareArguments ? native.prepareArguments(args) : args;
      if (typeof args.code === "string" && codemodePatchCellId(args.code) !== null) {
        try {
          Object.defineProperty(args, USED_PATCH_DIRECTIVE_SYM, { value: true, enumerable: false, configurable: true });
        } catch {}
      }
      const cellStore = resolveCellStore();
      const { background, interpreter, inheritedInterpreter, data, inheritedData, id: cellIdArg, action, cwd, inheritedCwd, resume, timeoutMs, nativeParams: nativeArgs, wasPatched, patchTargetId } = prepareShellSource(args, session, cellStore);
      const effectivePreparedData = data ?? inheritedData;
      const hasCode = typeof nativeArgs.code === "string";
      if (!hasCode && (cellIdArg !== undefined || action !== undefined)) {
        validateWorkbenchOptions({ hasCode: false, id: cellIdArg, action, background });
        return {
          ...nativeArgs,
          ...(cellIdArg !== undefined ? { id: cellIdArg } : {}),
          ...(action !== undefined ? { action } : {}),
          ...(background !== undefined ? { background } : {}),
          ...(interpreter !== undefined ? { interpreter } : {}),
          ...(data !== undefined ? { data } : {}),
          ...(cwd !== undefined ? { cwd } : {}),
          ...(resume !== undefined ? { resume } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        };
      }
      const prepared = native.prepareArguments ? native.prepareArguments(nativeArgs) : nativeArgs;
      const out = {
        ...prepared,
        ...(cellIdArg !== undefined ? { id: cellIdArg } : {}),
        ...(action !== undefined ? { action } : {}),
        ...(background !== undefined ? { background } : {}),
        ...(interpreter !== undefined ? { interpreter } : {}),
        ...(effectivePreparedData !== undefined ? { data: effectivePreparedData } : {}),
        ...(cwd !== undefined ? { cwd } : {}),
        ...(resume !== undefined ? { resume } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      };
      if (wasPatched) {
        try {
          Object.defineProperty(out, USED_PATCH_DIRECTIVE_SYM, { value: true, enumerable: false, configurable: true });
        } catch {}
        recordCarriedPatchMeta(out, {
          patchTargetId,
          inheritedInterpreter,
          inheritedCwd,
          inheritedData,
          at: Date.now(),
        });
      }
      return out;
    },
    prepareLoadout(loadout: any) {
      const changes = native.prepareLoadout?.(loadout);
      const descriptions: Record<string, string> = { ...(changes?.descriptions ?? {}) };
      // Re-apply active tooltap tool.yaml description overrides while keeping native Codemode: suffixes intact!
      const getEffective = (globalThis as any)[EFFECTIVE_DESCRIPTION_KEY];
      if (typeof getEffective === "function") {
        for (const [name, desc] of Object.entries(descriptions)) {
          if (name === native.name || typeof desc !== "string") continue;
          const override = getEffective(name);
          if (typeof override !== "string") continue;
          const suffixIdx = desc.indexOf("\n\nCodemode: ");
          descriptions[name] = suffixIdx >= 0
            ? `${override.trim()}${desc.slice(suffixIdx)}`
            : override;
        }
      }
      const excludedNow = resolveExcludedTools(undefined, loadout?.callable);
      lastExcludedFromLoadout = excludedNow;
      descriptions[native.name] = formatCodemodeDescription(descriptions[native.name] ?? native.description, excludedNow);
      return { ...changes, descriptions };
    },
    async execute(id: string, params: any, signal: AbortSignal | undefined, onUpdate: any, ctx: any) {
      const startedAt = Date.now();
      const cellStore = resolveCellStore(ctx);
      const preparedSource = prepareShellSource(params ?? {}, session, cellStore);
      const { background, interpreter, data, id: cellIdArg, action, cwd, resume, timeoutMs, nativeParams } = preparedSource;
      let { inheritedInterpreter, inheritedCwd, inheritedData, wasPatched, patchTargetId, touchedHunks } = preparedSource;
      if (!wasPatched) {
        const carried = consumeCarriedPatchMeta(params, nativeParams?.code);
        if (carried) {
          wasPatched = true;
          patchTargetId = carried.patchTargetId;
          if (!inheritedInterpreter) inheritedInterpreter = carried.inheritedInterpreter;
          if (!inheritedCwd) inheritedCwd = carried.inheritedCwd;
          if (inheritedData === undefined) inheritedData = carried.inheritedData;
        }
      }
      const hasCode = typeof nativeParams.code === "string";
      const { effectiveActions, cloneSpec } = validateWorkbenchOptions({ hasCode, id: cellIdArg, action, background });
      // Non-executing workbench actions: list, show, clone (without run)
      if (effectiveActions.includes("list")) {
        if (cellIdArg) {
          const cell = lookupCellRecord(cellIdArg, cellStore, session);
          if (!cell) throw new Error(`Unknown codemode cell ${cellIdArg}`);
          const text = formatCellSummaryLine(cell);
          return {
            content: [{ type: "text", text }],
            structuredContent: { cells: [cell], count: 1 },
            details: { action: "list", cellId: cell.id, count: 1 },
          };
        }
        const cells = listAllCellRecords(cellStore, session);
        const text = formatCellList(cells);
        return {
          content: [{ type: "text", text }],
          structuredContent: { cells, count: cells.length },
          details: { action: "list", count: cells.length },
        };
      }

      let existingCellId: string | undefined;
      let clonedFrom: string | undefined;
      let userCode: any = nativeParams.code;
      let effectiveInterpreter: CodemodeInterpreter = interpreter ?? inheritedInterpreter ?? options.defaultInterpreter ?? "quickjs";
      let effectiveRawCwd: string | undefined = cwd ?? inheritedCwd;
      let effectiveData: Record<string, unknown> | undefined = data ?? inheritedData;
      let execNativeParams = nativeParams;

      if (!hasCode && cellIdArg) {
        let targetCell: CodemodeCellRecord;
        if (cloneSpec) {
          const [fromId, toId] = cloneSpec;
          targetCell = cellStore.clone(fromId, toId, (lookupId) => lookupCellRecord(lookupId, undefined, session));
          clonedFrom = fromId;
          if (typeof session?.saveCodemodeCell === "function") {
            session.saveCodemodeCell(targetCell.code, targetCell.id);
          }
        } else {
          const found = lookupCellRecord(cellIdArg, cellStore, session);
          if (!found) throw new Error(`Unknown codemode cell ${cellIdArg}`);
          targetCell = found;
        }
        if (effectiveActions.includes("show")) {
          const text = formatCellShow(targetCell, clonedFrom);
          const lines = targetCell.code.split(/\r?\n/).length;
          const cellHash = computeCellHash(targetCell.code);
          return {
            content: [{ type: "text", text }],
            structuredContent: {
              id: targetCell.id,
              hash: cellHash,
              interpreter: targetCell.interpreter,
              lines,
              ...(typeof targetCell.ok === "boolean" ? { ok: targetCell.ok } : {}),
              code: targetCell.code,
              ...(clonedFrom ? { clonedFrom } : {}),
            },
            details: { action: "show", cellId: targetCell.id, cellHash, ...(clonedFrom ? { clonedFrom } : {}) },
          };
        }
        if (!effectiveActions.includes("run")) {
          const lines = targetCell.code.split(/\r?\n/).length;
          const text = `${targetCell.id} cloned from ${clonedFrom} (${targetCell.interpreter} · ${lines} ${lines === 1 ? "line" : "lines"})`;
          return {
            content: [{ type: "text", text }],
            structuredContent: { id: targetCell.id, clonedFrom, interpreter: targetCell.interpreter, lines },
            details: { action: "clone", cellId: targetCell.id, clonedFrom },
          };
        }
        existingCellId = targetCell.id;
        userCode = targetCell.code;
        effectiveInterpreter = interpreter ?? targetCell.interpreter;
        effectiveRawCwd = cwd ?? targetCell.cwd;
        effectiveData = data ?? targetCell.data;
        execNativeParams = { ...nativeParams, code: targetCell.code };
      }

      const isRestrictedCall = isRestrictedReadOnlyContext(ctx, options.getActiveTools?.());
      if (isRestrictedCall && typeof effectiveRawCwd === "string" && isLabCwdSpec(effectiveRawCwd)) {
        throw new Error(`Refused @lab workspace materialization in restricted read-only subagent context: ${effectiveRawCwd}`);
      }
      const resolvedEffectiveCwd = isRestrictedCall
        ? resolveContainedSubCwd(effectiveRawCwd, ctx?.cwd, { restricted: true, ctx })
        : resolveEffectiveCwd(effectiveRawCwd, ctx?.cwd, ctx);
      const projectRoot = canonicalProjectRoot(resolvedEffectiveCwd);
      const cwdOverride = effectiveRawCwd !== undefined ? resolvedEffectiveCwd : undefined;
      const evidenceStore = getEvidenceStore(ctx, fallbackSessionKey, undefined, { registeredTools: options.getRegisteredTools?.() });
      const sharedStore = resolveSharedStore(ctx);
      const replayJournal = resolveReplayJournal(ctx);
      const libStore = getSharedLibStore();
      const helperCtx = { ...(ctx && typeof ctx === "object" ? ctx : {}), cwd: resolvedEffectiveCwd, codemodeStateDir: sharedStore.dir };
      const parsedOptions = typeof userCode === "string" ? extractCodemodeOptions(userCode) : {};
      const effectiveTimeoutMs = timeoutMs ?? parsedOptions.timeoutMs ?? (options.foregroundWaitSeconds ?? CODEMODE_FOREGROUND_WAIT_SECONDS) * 1000;

      // Pre-exec JS/TS syntax gate for patched cells: leaves original cm-N uncorrupted and returns ±5L culprit window!
      if (wasPatched && typeof userCode === "string" && effectiveInterpreter !== "python3") {
        validatePatchedJsTsSyntax(userCode, patchTargetId ?? "cm-cell", touchedHunks);
      }

      // Unified <1ms AST pre-compile for JS/TS cells (QuickJS & Node 24)
      let precompiledCode: string | undefined;
      let exportedHelpers: ExportedHelperDef[] = [];
      let carriedBindings: CarriedNotebookBinding[] = [];
      let notebookReceipt = "";
      let autoImportEntries: Array<{ lens: StoredLens; firstUseWorkspace: boolean }> = [];
      let userImportBindings = new Set<string>();
      let hasNotebookVars = false;

      if (typeof userCode === "string" && effectiveInterpreter !== "python3") {
        let pre: ReturnType<typeof precompileCodemodeCell>;
        try {
          const rawForAst = transpileCodemodeRawLiterals(userCode);
          pre = precompileCodemodeCell(rawForAst, { enableNotebookCapture: true, enableExportHelpers: true });
        } catch (error) {
          throw enrichThrownCodemodeFailure(session, userCode, error, 0, existingCellId, {
            isQuickJs: effectiveInterpreter === "quickjs",
            cellStore,
            interpreter: effectiveInterpreter,
            cwd: cwdOverride,
            data: effectiveData,
          });
        }
        precompiledCode = pre.code;
        exportedHelpers = pre.exportedHelpers;
        hasNotebookVars = pre.declaredVars.length > 0;
        for (const imp of pre.staticImports) {
          for (const b of imp.bindings) userImportBindings.add(b);
        }

        const localBindingSet = new Set<string>(pre.localBindings);
        // Resolve auto-imported helpers from free identifiers (session -> workspace -> project),
        // skipping transitive helper names shadowed by caller-local declarations.
        autoImportEntries = libStore.resolveAutoImports(pre.freeIdentifiers, helperCtx, { excludeNames: localBindingSet });
        const autoHelperNames = new Set(autoImportEntries.map((e) => e.lens.name));
        const helperImportBindings = new Set<string>();
        for (const entry of autoImportEntries) {
          for (const b of entry.lens.importBindings ?? []) helperImportBindings.add(b);
        }

        // Auto-promote QuickJS -> Node 24 when an auto-imported helper requires node:* and caller omitted interpreter
        if (interpreter === undefined && effectiveInterpreter === "quickjs" && autoImportEntries.some((e) => e.lens.needsNode)) {
          effectiveInterpreter = "node";
        }

        // Resolve notebook carry-forward synchronously at startedAt (parallel-race guard: completedAt <= startedAt).
        // Union direct caller free identifiers with transitive auto-imported helper free identifiers,
        // excluding locally declared bindings in the caller cell, auto-imported helper names, and static import bindings.
        const freeForNotebookSet = new Set<string>();
        for (const ident of pre.freeIdentifiers) {
          if (!autoHelperNames.has(ident) && !localBindingSet.has(ident) && !userImportBindings.has(ident) && !helperImportBindings.has(ident)) {
            freeForNotebookSet.add(ident);
          }
        }
        for (const entry of autoImportEntries) {
          const hFree = Array.isArray(entry.lens.freeIdentifiers)
            ? entry.lens.freeIdentifiers
            : collectHelperFreeIdentifiers(entry.lens.source, entry.lens.name, entry.lens.importBindings);
          for (const ident of hFree) {
            if (!autoHelperNames.has(ident) && !localBindingSet.has(ident) && !userImportBindings.has(ident) && !helperImportBindings.has(ident)) {
              freeForNotebookSet.add(ident);
            }
          }
        }
        const freeForNotebook = [...freeForNotebookSet];
        const carried = sharedStore.resolveCarryForward({
          projectRoot,
          startedAt,
          freeIdentifiers: freeForNotebook,
        });
        carriedBindings = carried.bindings;
        notebookReceipt = carried.receiptLine;
      } else if (typeof userCode === "string" && effectiveInterpreter === "python3") {
        const eligibleNames = sharedStore.listEligibleCarryForwardNames({ projectRoot, startedAt });
        if (eligibleNames.length > 0) {
          const carried = sharedStore.resolveCarryForward({
            projectRoot,
            startedAt,
            freeIdentifiers: eligibleNames,
          });
          carriedBindings = carried.bindings;
          const pyLocalAssigned = new Set<string>();
          const strippedPy = userCode
            .replace(/'''[\s\S]*?'''|"""[\s\S]*?"""|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g, " ")
            .replace(/#[^\n]*/g, "");
          for (const line of strippedPy.split(/\r?\n/)) {
            const assignM = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=]+)?=(?!=)/.exec(line);
            if (assignM?.[1]) pyLocalAssigned.add(assignM[1]);
            const defM = /^\s*(?:async\s+)?(?:def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(line);
            if (defM?.[1]) pyLocalAssigned.add(defM[1]);
            const forM = /^\s*(?:async\s+)?for\s+([A-Za-z_][A-Za-z0-9_]*)\s+in\b/.exec(line);
            if (forM?.[1]) pyLocalAssigned.add(forM[1]);
          }
          const noAttrOrKw = strippedPy
            .replace(/\.\s*[A-Za-z_][A-Za-z0-9_]*/g, " ")
            .replace(/\b[A-Za-z_][A-Za-z0-9_]*\s*(?==(?!=))/g, " ");
          const referencedInPy = new Set(noAttrOrKw.match(/\b[A-Za-z_][A-Za-z0-9_]*\b/g) ?? []);
          const actuallyUsed = carriedBindings.filter((b) => referencedInPy.has(b.name) && !pyLocalAssigned.has(b.name));
          if (actuallyUsed.length > 0) {
            notebookReceipt = sharedStore.resolveCarryForward({
              projectRoot,
              startedAt,
              freeIdentifiers: actuallyUsed.map((b) => b.name),
            }).receiptLine;
          }
        }
      }
      const persistExportedHelpers = (): Array<{ name: string; scope: "session" | "workspace"; sourceHash: string }> => {
        const saved: Array<{ name: string; scope: "session" | "workspace"; sourceHash: string }> = [];
        for (const h of exportedHelpers) {
          const res = libStore.save(
            {
              name: h.name,
              source: h.source,
              doc: `Exported helper ${h.name}`,
              scope: h.scope,
              imports: h.imports,
              importBindings: h.importBindings,
              freeIdentifiers: h.freeIdentifiers,
              needsNode: h.needsNode,
              disallowBuiltins: true,
            },
            helperCtx,
          );
          saved.push({ name: h.name, scope: h.scope, sourceHash: res.sourceHash });
        }
        return saved;
      };

      const buildHelperReceipt = (savedHelpers: Array<{ name: string; scope: "session" | "workspace"; sourceHash: string }>): string => {
        const labels: string[] = [];
        const seen = new Set<string>();
        for (const entry of autoImportEntries) {
          if (seen.has(entry.lens.name)) continue;
          seen.add(entry.lens.name);
          labels.push(
            entry.firstUseWorkspace && entry.lens.sourceHash
              ? `${entry.lens.name} (workspace#${entry.lens.sourceHash})`
              : entry.lens.name,
          );
        }
        for (const h of savedHelpers) {
          if (seen.has(h.name)) continue;
          seen.add(h.name);
          labels.push(h.scope === "workspace" ? `${h.name} (workspace#${h.sourceHash})` : h.name);
        }
        return labels.length > 0 ? `[helpers: ${labels.join(", ")}]` : "";
      };

      let activeReplayCellId = existingCellId;
      let replayCallSeq = 0;
      let replayedCallCount = 0;
      const replayController: ReplayController = {
        getCellId: () => activeReplayCellId,
        resume: Boolean(resume),
        journal: replayJournal,
        nextCallIndex: () => replayCallSeq++,
        onReplayed: () => { replayedCallCount++; },
        getReplayedCount: () => replayedCallCount,
      };

      const ensureStoreBridgeOps = () => {
        const bridge = getCodemodeBridge();
        bridge.set("store.get", async (args) => ({ ok: true, value: sharedStore.get(String(args?.key ?? "")) }));
        bridge.set("store.set", async (args) => { sharedStore.set(String(args?.key ?? ""), args?.value); return { ok: true }; });
        bridge.set("store.setMany", async (args) => { sharedStore.setMany(args?.entries ?? {}); return { ok: true }; });
        bridge.set("store.keys", async () => ({ ok: true, keys: sharedStore.keys() }));
        bridge.set("store.setReturn", async (args, callCtx) => {
          const rootKey = typeof callCtx?.__jeitoRootId === "string" ? callCtx.__jeitoRootId : undefined;
          const callId = typeof callCtx?.toolCallId === "string" ? callCtx.toolCallId : undefined;
          const parentId = typeof callCtx?.parentToolCallId === "string" ? callCtx.parentToolCallId : undefined;
          const run = (rootKey && activeQuickJsRuns.get(rootKey))
            || (parentId && activeQuickJsRuns.get(parentId))
            || (callId && activeQuickJsRuns.get(callId))
            || latestQuickJsRun;
          if (run) {
            run.hasCaptured = true;
            run.sharedStore.persistReturnValue(run.cellId, args?.value);
          } else {
            sharedStore.persistReturnValue(typeof args?.cellId === "string" ? args.cellId : undefined, args?.value);
          }
          return { ok: true };
        });
        bridge.set("nb.flush", async (args, callCtx) => {
          const rootKey = typeof callCtx?.__jeitoRootId === "string" ? callCtx.__jeitoRootId : undefined;
          const callId = typeof callCtx?.toolCallId === "string" ? callCtx.toolCallId : undefined;
          const parentId = typeof callCtx?.parentToolCallId === "string" ? callCtx.parentToolCallId : undefined;
          const run = (rootKey && activeQuickJsRuns.get(rootKey))
            || (parentId && activeQuickJsRuns.get(parentId))
            || (callId && activeQuickJsRuns.get(callId))
            || latestQuickJsRun;
          if (run && args?.entries && typeof args.entries === "object") {
            run.flushedNbVars = { ...(run.flushedNbVars ?? {}), ...args.entries };
          }
          return { ok: true };
        });
        bridge.set("nb.hydrate", async (args) => {
          const res = sharedStore.readNotebookSidecar(String(args?.file ?? ""));
          return res.ok ? { ok: true, value: res.value } : res;
        });
        bridge.set("probe.save", async (args, callCtx) => {
          try {
            return saveContinuousProbe(sharedStore.dir, String(args?.name ?? ""), args?.source, {
              cwd: args?.cwd ?? callCtx?.cwd ?? resolvedEffectiveCwd,
              timeoutMs: args?.timeoutMs,
            });
          } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) };
          }
        });
        bridge.set("probe.list", async () => ({ ok: true, probes: loadSavedProbes(sharedStore.dir) }));
        bridge.set("probe.remove", async (args) => {
          try { return removeContinuousProbe(sharedStore.dir, String(args?.name ?? "")); }
          catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
        });
        bridge.set("probe.runSaved", async (args, callCtx) => {
          try { return await runSavedProbes(sharedStore.dir, { cwd: args?.cwd ?? callCtx?.cwd ?? resolvedEffectiveCwd, timeoutMs: args?.timeoutMs }); }
          catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
        });
        bridge.set("ego.state", async () => ({ ok: true, ...getEgoState(sharedStore) }));
        bridge.set("ego.reset", async () => resetEgoState(sharedStore));
        bridge.set("ego.run", async (args, callCtx, callSignal) =>
          runEgoBrowser(String(args?.code ?? ""), { ...(args ?? {}), cwd: callCtx?.cwd ?? resolvedEffectiveCwd }, sharedStore, callSignal),
        );
        bridge.set("ego.tabGoto", async (args, callCtx, callSignal) =>
          runEgoTabGoto(String(args?.tab ?? args?.page ?? "main"), String(args?.url ?? ""), { ...(args ?? {}), cwd: callCtx?.cwd ?? resolvedEffectiveCwd }, sharedStore, callSignal),
        );
        bridge.set("ego.tabAudit", async (args, callCtx, callSignal) =>
          runEgoTabAudit(String(args?.tab ?? args?.page ?? "main"), { ...(args ?? {}), cwd: callCtx?.cwd ?? resolvedEffectiveCwd }, sharedStore, callSignal),
        );
        bridge.set("ego.tabEval", async (args, callCtx, callSignal) =>
          runEgoTabEval(String(args?.tab ?? args?.page ?? "main"), String(args?.code ?? ""), { ...(args ?? {}), cwd: callCtx?.cwd ?? resolvedEffectiveCwd }, sharedStore, callSignal),
        );
        bridge.set("ego.tabClickText", async (args, callCtx, callSignal) =>
          runEgoTabClickText(String(args?.tab ?? args?.page ?? "main"), String(args?.text ?? ""), { ...(args ?? {}), cwd: callCtx?.cwd ?? resolvedEffectiveCwd }, sharedStore, callSignal),
        );
        bridge.set("ego.tabFillReact", async (args, callCtx, callSignal) =>
          runEgoTabFillReact(String(args?.tab ?? args?.page ?? "main"), String(args?.selector ?? ""), String(args?.value ?? ""), { ...(args ?? {}), cwd: callCtx?.cwd ?? resolvedEffectiveCwd }, sharedStore, callSignal),
        );
        bridge.set("ego.xray", async (args, callCtx, callSignal) =>
          runEgoXray({ ...(args ?? {}), cwd: callCtx?.cwd ?? resolvedEffectiveCwd }, sharedStore, callSignal),
        );
        bridge.set("ego.captureStrip", async (args, callCtx, callSignal) =>
          runEgoCaptureStrip({ ...(args ?? {}), cwd: callCtx?.cwd ?? resolvedEffectiveCwd }, sharedStore, callSignal),
        );
        bridge.set("ego.visualDiff", async (args, callCtx, callSignal) =>
          runEgoVisualDiff({ ...(args ?? {}), cwd: callCtx?.cwd ?? resolvedEffectiveCwd }, sharedStore, callSignal),
        );
        bridge.set("ego.snapshot", async (args, callCtx, callSignal) =>
          runEgoSnapshot({ ...(args ?? {}), cwd: callCtx?.cwd ?? resolvedEffectiveCwd }, sharedStore, callSignal),
        );
        bridge.set("ego.act", async (args, callCtx, callSignal) =>
          runEgoAct(String(args?.ref ?? ""), args?.action, { ...(args ?? {}), cwd: callCtx?.cwd ?? resolvedEffectiveCwd }, sharedStore, callSignal),
        );
        bridge.set("ego.inspect", async (args, callCtx, callSignal) =>
          runEgoInspect({ ...(args ?? {}), cwd: callCtx?.cwd ?? resolvedEffectiveCwd }, sharedStore, callSignal),
        );
        bridge.set("ego.actSequence", async (args, callCtx, callSignal) =>
          runEgoActSequence(Array.isArray(args?.steps) ? args.steps : [], { ...(args ?? {}), cwd: callCtx?.cwd ?? resolvedEffectiveCwd }, sharedStore, callSignal),
        );
        bridge.set("ego.baselineLock", async (args, callCtx, callSignal) =>
          runEgoBaselineLock({ ...(args ?? {}), cwd: callCtx?.cwd ?? resolvedEffectiveCwd }, undefined, sharedStore, callSignal),
        );
        bridge.set("ego.lockBaseline", async (args, callCtx, callSignal) =>
          runEgoLockBaseline({ ...(args ?? {}), cwd: callCtx?.cwd ?? resolvedEffectiveCwd }, undefined, sharedStore, callSignal),
        );
        bridge.set("ego.compare", async (args, callCtx, callSignal) =>
          runEgoCompare({ ...(args ?? {}), cwd: callCtx?.cwd ?? resolvedEffectiveCwd }, sharedStore, callSignal),
        );
        bridge.set("visual.compare", async (args, callCtx, callSignal) =>
          runEgoCompare({ ...(args ?? {}), cwd: callCtx?.cwd ?? resolvedEffectiveCwd }, sharedStore, callSignal),
        );
        bridge.set("world.forkPreview", async (args, callCtx, callSignal) => {
          try { return await executeWorldForkPreview(args, callCtx, callSignal, sharedStore, resolvedEffectiveCwd, isRestrictedReadOnlyContext(callCtx, options.getActiveTools?.())); }
          catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
        });
        bridge.set("world.discriminate", async (args, callCtx, callSignal) => {
          try { return await executeWorldDiscriminate(args, callCtx, callSignal, resolvedEffectiveCwd, isRestrictedReadOnlyContext(callCtx, options.getActiveTools?.())); }
          catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
        });
        bridge.set("probe.diff", async (args, callCtx) => {
          try {
            const target = String(args?.target ?? args?.spec ?? args?.arg0 ?? "");
            const restricted = isRestrictedReadOnlyContext(callCtx, options.getActiveTools?.());
            const safeCwd = resolveContainedSubCwd(args?.cwd, callCtx?.cwd ?? resolvedEffectiveCwd, { restricted, ctx: callCtx });
            return await runDiffSemantics(target, { ...(args ?? {}), cwd: safeCwd, restricted });
          } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) };
          }
        });
        bridge.set("verify.diffSemantics", async (args, callCtx) => {
          try {
            const pathOrTarget = typeof args?.target === "string" ? args.target : (typeof args?.path === "string" ? args.path : (typeof args?.arg0 === "string" ? args.arg0 : undefined));
            const restricted = isRestrictedReadOnlyContext(callCtx, options.getActiveTools?.());
            const safeCwd = resolveContainedSubCwd(args?.cwd, callCtx?.cwd ?? resolvedEffectiveCwd, { restricted, ctx: callCtx });
            return await verifyDiffSemantics(pathOrTarget, { ...(args ?? {}), cwd: safeCwd, restricted });
          } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) };
          }
        });
        bridge.set("probe.xray", async (args, callCtx, callSignal) => {
          try {
            const restricted = isRestrictedReadOnlyContext(callCtx, options.getActiveTools?.());
            const safeCwd = resolveContainedSubCwd(args?.cwd, callCtx?.cwd ?? resolvedEffectiveCwd, { restricted, ctx: callCtx });
            return await runProbeXray({ ...(args ?? {}), cwd: safeCwd, restricted }, callSignal);
          } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) };
          }
        });
        bridge.set("probe.why", async (args, callCtx, callSignal) => {
          try {
            const restricted = isRestrictedReadOnlyContext(callCtx, options.getActiveTools?.());
            const safeCwd = resolveContainedSubCwd(args?.cwd, callCtx?.cwd ?? resolvedEffectiveCwd, { restricted, ctx: callCtx });
            const input = args && typeof args === "object" && !Array.isArray(args) ? { ...args, cwd: safeCwd } : { cmd: String(args ?? ""), cwd: safeCwd };
            return await runProbeWhy(input, { cwd: safeCwd, signal: callSignal, restricted });
          } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) };
          }
        });
        bridge.set("probe.schedule", async (args, callCtx) => {
          try {
            const restricted = isRestrictedReadOnlyContext(callCtx, options.getActiveTools?.());
            const safeCwd = resolveContainedSubCwd(args?.cwd, callCtx?.cwd ?? resolvedEffectiveCwd, { restricted, ctx: callCtx });
            const rawObj = args && typeof args === "object" && !Array.isArray(args) ? args : {};
            return await runChronosSchedule({
              ...(typeof rawObj.cmd === "string" ? { cmd: rawObj.cmd } : {}),
              ...(typeof rawObj.fn === "string" ? { fn: rawObj.fn } : {}),
              ...(typeof rawObj.testCode === "string" ? { testCode: rawObj.testCode } : {}),
              ...(typeof rawObj.testNear === "string" ? { testNear: rawObj.testNear } : {}),
              cwd: safeCwd,
              ...parseScheduleArg(rawObj.schedule ?? rawObj, rawObj),
            });
          } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) };
          }
        });
        bridge.set("probe.test", async (args, callCtx, callSignal) => {
          try {
            const probeId = normalizeProbeDraftId(args?.id);
            const restricted = isRestrictedReadOnlyContext(callCtx, options.getActiveTools?.());
            const safeCwd = resolveContainedSubCwd(args?.cwd, callCtx?.cwd ?? resolvedEffectiveCwd, { restricted, ctx: callCtx });
            const code = String(args?.code ?? "");
            const hasExistingPath = typeof args?.path === "string" && args.path.trim().length > 0;
            if (code.trim() || !hasExistingPath) {
              saveProbeDraft(sharedStore, evidenceStore, {
                id: probeId,
                code,
                near: typeof args?.near === "string" ? args.near : undefined,
                baseDiff: typeof args?.baseDiff === "boolean" ? args.baseDiff : undefined,
                runner: typeof args?.runner === "string" ? (args.runner as any) : undefined,
                command: typeof args?.command === "string" ? args.command : undefined,
                cwd: safeCwd,
              });
            }
            const res = await executeProbeTestEnhanced(bridge, args, callCtx, callSignal, resolvedEffectiveCwd, restricted);
            const graduateHint = formatProbeGraduateHint(probeId);
            const out: any = res && typeof res === "object"
              ? { ...res, probeId, ...(hasExistingPath ? {} : { graduateHint }) }
              : { ok: Boolean(res), probeId, ...(hasExistingPath ? {} : { graduateHint }) };
            if (typeof args?.promoteTo === "string" && args.promoteTo.trim() && out.ok === true) {
              const promoted = await promoteProbeDraft(sharedStore, evidenceStore, probeId, args.promoteTo.trim(), {
                overwrite: args?.overwrite === true,
                append: args?.append === true,
                cwd: safeCwd,
                ctx: callCtx,
                signal: callSignal,
                restricted,
              });
              out.promoted = promoted;
            }
            if (out.ok === true && !out.promoted && !hasExistingPath) {
              const promoteReminder = `-> probe.promote(${JSON.stringify(probeId)}, "<dest>")`;
              if (typeof out.text === "string" && out.text.trim()) {
                if (!out.text.includes("probe.promote(")) out.text = `${out.text}\n${promoteReminder}`;
              } else {
                out.text = [typeof out.output === "string" ? out.output.trim() : "", promoteReminder].filter(Boolean).join("\n");
              }
            }
            return out;
          } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) };
          }
        });
        bridge.set("probe.edit", async (args, callCtx, callSignal) => {
          try {
            const updated = editProbeDraft(sharedStore, evidenceStore, args?.id, args?.patch);
            const runOpts = args?.runOpts;
            const shouldRun = runOpts === true
              || (runOpts && typeof runOpts === "object" && (
                runOpts.run === true
                || runOpts.near !== undefined
                || runOpts.baseDiff !== undefined
                || runOpts.runner !== undefined
                || runOpts.schedule !== undefined
              ));
            if (shouldRun) {
              const ro = runOpts && typeof runOpts === "object" ? runOpts : {};
              const testArgs = {
                id: updated.id,
                code: updated.code,
                near: ro.near ?? updated.near,
                baseDiff: ro.baseDiff ?? updated.baseDiff,
                runner: ro.runner ?? updated.runner,
                command: ro.command ?? updated.command,
                timeoutMs: ro.timeoutMs,
                schedule: ro.schedule,
                cwd: ro.cwd ?? updated.cwd,
              };
              const testRes = await executeProbeTestEnhanced(bridge, testArgs, callCtx, callSignal, resolvedEffectiveCwd);
              const editOut: any = {
                ...(testRes && typeof testRes === "object" ? testRes : { ok: Boolean(testRes) }),
                edited: true,
                probeId: updated.id,
                graduateHint: formatProbeGraduateHint(updated.id),
                lines: updated.code.split(/\r?\n/).length,
                bytes: Buffer.byteLength(updated.code, "utf8"),
              };
              if (editOut.ok === true && !editOut.promoted) {
                const promoteReminder = `-> probe.promote(${JSON.stringify(updated.id)}, "<dest>")`;
                if (typeof editOut.text === "string" && editOut.text.trim()) {
                  if (!editOut.text.includes("probe.promote(")) editOut.text = `${editOut.text}\n${promoteReminder}`;
                } else {
                  editOut.text = [typeof editOut.output === "string" ? editOut.output.trim() : "", promoteReminder].filter(Boolean).join("\n");
                }
              }
              return editOut;
            }
            return {
              ok: true,
              edited: true,
              probeId: updated.id,
              graduateHint: formatProbeGraduateHint(updated.id),
              lines: updated.code.split(/\r?\n/).length,
              bytes: Buffer.byteLength(updated.code, "utf8"),
              text: `-> probe.promote(${JSON.stringify(updated.id)}, "<dest>")`,
            };
          } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) };
          }
        });
        bridge.set("probe.promote", async (args, callCtx, callSignal) => {
          try {
            const restricted = isRestrictedReadOnlyContext(callCtx, options.getActiveTools?.());
            const safeCwd = resolveContainedSubCwd(args?.cwd, callCtx?.cwd ?? resolvedEffectiveCwd, { restricted, ctx: callCtx });
            const rawDest = typeof args?.destPath === "string" ? args.destPath.trim() : "";
            const rawId = args?.id;
            const effectiveId = rawDest ? rawId : "last";
            const effectiveDest = rawDest || (typeof rawId === "string" ? rawId.trim() : "");
            return await promoteProbeDraft(sharedStore, evidenceStore, effectiveId, effectiveDest, {
              overwrite: args?.overwrite === true,
              append: args?.append === true,
              cwd: safeCwd,
              ctx: callCtx,
              signal: callSignal,
              restricted,
            });
          } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) };
          }
        });
        bridge.set("probe.matrix", async (args, callCtx, callSignal) => {
          try {
            const restricted = isRestrictedReadOnlyContext(callCtx, options.getActiveTools?.());
            const safeCwd = resolveContainedSubCwd(args?.cwd, callCtx?.cwd ?? resolvedEffectiveCwd, { restricted, ctx: callCtx });
            return await runProbeMatrix(args?.target ?? "", args?.factors ?? {}, {
              mapArgs: args?.mapArgs,
              baseDiff: typeof args?.baseDiff === "boolean" ? args.baseDiff : undefined,
              baseRef: typeof args?.baseRef === "string" ? args.baseRef : undefined,
              beforeSource: typeof args?.beforeSource === "string" ? args.beforeSource : undefined,
              check: args?.check,
              maxCells: typeof args?.maxCells === "number" ? args.maxCells : undefined,
              timeoutMs: typeof args?.timeoutMs === "number" ? args.timeoutMs : undefined,
              spread: typeof args?.spread === "boolean" ? args.spread : undefined,
              cwd: safeCwd,
              restricted,
            }, callSignal);
          } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) };
          }
        });
        bridge.set("probe.fuzz", async (args, callCtx) => {
          try {
            const restricted = isRestrictedReadOnlyContext(callCtx, options.getActiveTools?.());
            const safeCwd = resolveContainedSubCwd(args?.cwd, callCtx?.cwd ?? resolvedEffectiveCwd, { restricted, ctx: callCtx });
            return await runProbeFuzz(args?.target ?? args?.fn, args?.arbitraries, { ...(args ?? {}), cwd: safeCwd }, { cwd: safeCwd });
          } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) };
          }
        });
        bridge.set("verify.perturb", async (args, callCtx) => {
          try {
            const restricted = isRestrictedReadOnlyContext(callCtx, options.getActiveTools?.());
            const safeCwd = resolveContainedSubCwd(args?.cwd, callCtx?.cwd ?? resolvedEffectiveCwd, { restricted, ctx: callCtx });
            return await runVerifyPerturb({ ...(args ?? {}), cwd: safeCwd }, { cwd: safeCwd });
          } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) };
          }
        });
        bridge.set("verify.prosecute", async (args, callCtx) => {
          try {
            const restricted = isRestrictedReadOnlyContext(callCtx, options.getActiveTools?.());
            if (restricted) return { ok: false, error: "verify.prosecute is disabled in read-only context" };
            const safeCwd = resolveContainedSubCwd(args?.cwd, callCtx?.cwd ?? resolvedEffectiveCwd, { restricted, ctx: callCtx });
            return await runVerifyProsecute({ ...(args ?? {}), cwd: safeCwd }, { cwd: safeCwd });
          } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) };
          }
        });
        bridge.set("trace.run", async (args, callCtx) => {
          try {
            const restricted = isRestrictedReadOnlyContext(callCtx, options.getActiveTools?.());
            const safeCwd = resolveContainedSubCwd(args?.cwd, callCtx?.cwd ?? resolvedEffectiveCwd, { restricted, ctx: callCtx });
            const sessionId = resolveLabSessionId(callCtx);
            return await runTrace({ ...(args ?? {}), run: String(args?.run ?? args?.cmd ?? ""), cwd: safeCwd, sessionId });
          } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) };
          }
        });
        bridge.set("trace.diff", async (args, callCtx) => {
          try {
            const restricted = isRestrictedReadOnlyContext(callCtx, options.getActiveTools?.());
            const safeCwd = resolveContainedSubCwd(args?.cwd, callCtx?.cwd ?? resolvedEffectiveCwd, { restricted, ctx: callCtx });
            const sessionId = resolveLabSessionId(callCtx);
            return await runTraceDiff(args?.base, args?.candidate, { ...(args ?? {}), cwd: safeCwd, sessionId });
          } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) };
          }
        });
        bridge.set("sessions.live", async (args, callCtx) => {
          if (
            args && typeof args === "object"
            && (("rootDir" in args && args.rootDir !== undefined) || ("sessionsDir" in args && args.sessionsDir !== undefined))
          ) {
            return { ok: false, error: "Caller-supplied rootDir is disallowed for sessions.*; sessions are restricted to the host sessions root" };
          }
          try {
            return liveSessions({
              cwd: typeof args?.cwd === "string" && args.cwd.trim() ? args.cwd : (callCtx?.cwd ?? resolvedEffectiveCwd),
              windowMinutes: args?.windowMinutes,
              limit: args?.limit,
              allWorkspaces: args?.allWorkspaces === true,
              stuckThresholdMs: args?.stuckThresholdMs,
            });
          } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) };
          }
        });
        registerDeltaBridgeOps(bridge, resolvedEffectiveCwd, options.getActiveTools);
        registerLabBridgeOps(bridge, resolvedEffectiveCwd);
      };

      const applyPostRunMetadata = (
        res: any,
        cellId: string | undefined,
        savedHelpers: Array<{ name: string; scope: "session" | "workspace"; sourceHash: string }>,
      ): any => {
        const receipts: string[] = [];
        if (notebookReceipt) receipts.push(notebookReceipt);
        const helperLine = buildHelperReceipt(savedHelpers);
        if (helperLine) receipts.push(helperLine);
        if (replayedCallCount > 0 && cellId) {
          receipts.push(`[replay: replayed ${replayedCallCount} cached read-only tool call${replayedCallCount === 1 ? "" : "s"} from ${cellId}]`);
        }
        prependReceipts(res, receipts);
        if (res && typeof res === "object") {
          if (!res.details || typeof res.details !== "object") res.details = {};
          if (typeof userCode === "string") res.details.cellHash = computeCellHash(userCode);
          if (carriedBindings.length > 0) res.details.carriedVars = carriedBindings.map((b) => b.name);
          if (savedHelpers.length > 0) res.details.exportedHelpers = savedHelpers.map((h) => h.name);
          if (autoImportEntries.length > 0) res.details.autoImportedHelpers = autoImportEntries.map((e) => e.lens.name);
          if (replayedCallCount > 0) res.details.replayedCalls = replayedCallCount;
        }
        return res;
      };

      if (effectiveInterpreter === "v8" && !background) {
        const rootId = typeof ctx?.toolCallId === "string" && ctx.toolCallId ? ctx.toolCallId : id;
        const subCallLspCollector = createSubCallLspCollector();
        const subCallVerifyCollector = createSubCallVerifyCollector();
        const execCtx = buildCodemodeExecContext(ctx ?? {}, {
          cwdOverride,
          rootId,
          capabilityLedger,
          session,
          replay: replayController,
          codemodeStateDir: sharedStore.dir,
          evidenceStore,
        });
        ensureStoreBridgeOps();
        const cellId = existingCellId ?? (typeof userCode === "string" ? saveNewCell(cellStore, userCode, "v8", cwdOverride, effectiveData) : undefined);
        activeReplayCellId = cellId;
        const replKey = `${isRestrictedCall ? "ro" : "rw"}:${resolvedEffectiveCwd}`;
        const repl = options.getReplClient
          ? options.getReplClient(ctx, {
              cwd: resolvedEffectiveCwd,
              readOnly: isRestrictedCall,
              ...(isRestrictedCall ? { allowedReadRoots: [resolvedEffectiveCwd] } : {}),
            })
          : (() => {
              let client = ownReplClients.get(replKey);
              if (!client) {
                client = new V8ReplClient({
                  cwd: resolvedEffectiveCwd,
                  sessionDir: sharedStore.dir,
                  framesDbPath: evidenceStore?.dbPath,
                  defaultTimeoutMs: (options.foregroundWaitSeconds ?? CODEMODE_FOREGROUND_WAIT_SECONDS) * 1000,
                  ...(isRestrictedCall ? { readOnly: true, allowedReadRoots: [resolvedEffectiveCwd] } : {}),
                });
                ownReplClients.set(replKey, client);
              }
              return client;
            })();
        repl.setToolHandler(createV8ReplHostToolHandler({
          execCtx,
          cwd: resolvedEffectiveCwd,
          signal,
          resolveBridgeOp: (op) => resolveBridgeHandler(getCodemodeBridge(), op),
          libStore,
          evidenceStore,
          session,
          capabilityLedger,
          lspCollector: subCallLspCollector,
          verifyCollector: subCallVerifyCollector,
          callKey: rootId,
          getRegisteredTools: options.getRegisteredTools,
        }));
        const codeToRun = typeof userCode === "string"
          ? userCode.replace(/^[ \t]*\/\/ @options:[^\r\n]*(?:\r?\n|$)/, "")
          : "";
        const excludedToolsNow = resolveExcludedTools(ctx);
        const ctxWithCatalog = ctx && typeof ctx === "object"
          ? Object.assign(Object.create(Object.getPrototypeOf(ctx)), ctx, { __jeitoRegisteredTools: options.getRegisteredTools })
          : { __jeitoRegisteredTools: options.getRegisteredTools };
        const sessionSnapshot = buildLiveSessionSnapshot(ctxWithCatalog, evidenceStore, sharedStore.dir);

        const SUBCALL_DEPTH_SYM = Symbol.for("pi.jeito.activeCodemodeSubcallDepth.v1");
        const gAny = globalThis as Record<symbol, any>;
        gAny[SUBCALL_DEPTH_SYM] = Number(gAny[SUBCALL_DEPTH_SYM] ?? 0) + 1;
        let evalRes: Awaited<ReturnType<typeof repl.eval>>;
        try {
          evalRes = await repl.eval(codeToRun, {
            filename: cellId ? `${cellId}.ts` : "cell.ts",
            cwd: resolvedEffectiveCwd,
            timeoutMs: effectiveTimeoutMs,
            data: effectiveData,
            runId: cellId,
            sessionSnapshot,
            ...(excludedToolsNow.length > 0 ? { excludedTools: excludedToolsNow } : {}),
          });
        } finally {
          gAny[SUBCALL_DEPTH_SYM] = Math.max(0, Number(gAny[SUBCALL_DEPTH_SYM] ?? 1) - 1);
        }
        const subCallLsp = subCallLspCollector.snapshot();
        const subCallVerifyOk = subCallVerifyCollector.snapshot();
        const formatted = formatV8ReplResult(evalRes, {
          evidenceStore,
          cellId,
          wasPatched,
          userCode: typeof userCode === "string" ? userCode : undefined,
          clonedFrom,
          ...(subCallLsp ? { subCallLsp } : {}),
          ...(subCallVerifyOk ? { subCallVerifyOk: true } : {}),
        });
        attachCapabilityMetadata(formatted, capabilityLedger, rootId);
        if (formatted.isError) {
          return enrichCodemodeFailure(session, userCode, formatted, 0, cellId, {
            cellStore,
            evidenceStore,
            interpreter: "v8",
            cwd: resolvedEffectiveCwd,
            sessionId: safeSessionId(ctx),
            wasPatched,
          });
        }
        if (cellId) cellStore.markOutcome(cellId, true);
        if (evalRes.value !== undefined) {
          sharedStore.persistReturnValue(cellId, evalRes.value);
        }
        const savedHelpers = persistExportedHelpers();
        applyPostRunMetadata(formatted, cellId, savedHelpers);
        const wsExtra: string[] = [];
        const sessionBaseCwd = ctx?.cwd ? resolve(String(ctx.cwd)) : process.cwd();
        if (cwdOverride && resolve(resolvedEffectiveCwd) !== sessionBaseCwd) {
          const nowMs = Date.now();
          const shaCache: Map<string, { sha: string; expiresAt: number }> =
            (globalThis as any).__jeitoWtShortShaCache
            ?? ((globalThis as any).__jeitoWtShortShaCache = new Map<string, { sha: string; expiresAt: number }>());
          const canonKey = resolve(resolvedEffectiveCwd);
          const hit = shaCache.get(canonKey);
          let wtSha = "";
          if (hit && hit.expiresAt > nowMs) {
            wtSha = hit.sha;
          } else {
            try {
              wtSha = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: resolvedEffectiveCwd, encoding: "utf8", timeout: 1500, stdio: ["ignore", "pipe", "ignore"] }).trim();
            } catch {}
            shaCache.set(canonKey, { sha: wtSha, expiresAt: nowMs + 5_000 });
          }
          wsExtra.push(`[cwd: ${basename(resolvedEffectiveCwd)}${wtSha ? `@${wtSha}` : ""} (${resolvedEffectiveCwd})]`);
        }
        if (!announcedWsLibsCwds.has(resolvedEffectiveCwd)) {
          announcedWsLibsCwds.add(resolvedEffectiveCwd);
          try {
            const wsHint = formatWorkspaceLibsHint(resolvedEffectiveCwd);
            if (wsHint) {
              wsExtra.push(wsHint);
              if (formatted.details && typeof formatted.details === "object") {
                formatted.details.workspaceLibsHint = wsHint;
              }
            }
          } catch {}
        }
        const helperSessKey = safeSessionId(ctx) || fallbackSessionKey;
        const helperHint = maybeReusableHelperHint(helperSessKey, userCode, cellId, wasPatched, Boolean(existingCellId));
        if (helperHint) {
          wsExtra.push(helperHint);
          if (formatted.details && typeof formatted.details === "object") {
            formatted.details.reusableHelperHint = helperHint;
          }
        }
        if (typeof evalRes.reuseHint === "string" && evalRes.reuseHint) {
          wsExtra.push(evalRes.reuseHint);
        }
        if (Array.isArray(evalRes.nonZeroShellCalls) && evalRes.nonZeroShellCalls.length > 0 && cellId && typeof userCode === "string" && userCode.trim()) {
          const lastFail = evalRes.nonZeroShellCalls[evalRes.nonZeroShellCalls.length - 1]!;
          wsExtra.push(
            `[non-zero shell exit (${lastFail.exitCode}: ${lastFail.cmd}) — numbered cell source for // @patch ${cellId} with REPLACE MATCH:]\n`
            + formatNumberedCellExcerpt(cellId, userCode, { maxLines: 40 }),
          );
        }
        return attachCellMetadata(formatted, cellId, wasPatched, evidenceStore, userCode, wsExtra);
      }

      if (effectiveInterpreter === "v8" && background) {
        effectiveInterpreter = "node";
        try {
          const v8SnapPath = join(sharedStore.dir, "v8-heap-snapshot.json");
          if (existsSync(v8SnapPath)) {
            const parsedV8 = JSON.parse(readFileSync(v8SnapPath, "utf8"));
            if (Array.isArray(parsedV8?.entries)) {
              const existingNames = new Set(carriedBindings.map((b) => b.name));
              for (const ent of parsedV8.entries) {
                const bName = typeof ent?.name === "string" ? ent.name : "";
                if (!bName || existingNames.has(bName) || userImportBindings.has(bName)) continue;
                existingNames.add(bName);
                const valBytes = Buffer.byteLength(JSON.stringify(ent.value) ?? "0", "utf8");
                carriedBindings.push({
                  name: bName,
                  value: ent.value,
                  cellId: typeof ent.definingRunId === "string" ? ent.definingRunId : "v8-heap",
                  bytes: valBytes,
                  stale: false,
                });
              }
            }
          }
          const benchDir = join(sharedStore.dir, "bench");
          if (existsSync(benchDir)) {
            const existingHelperNames = new Set(autoImportEntries.map((e) => e.lens.name));
            for (const f of readdirSync(benchDir)) {
              if (!f.endsWith(".ts")) continue;
              const fnName = f.slice(0, -3);
              if (!/^[A-Za-z_$][\w$]*$/.test(fnName) || existingHelperNames.has(fnName) || userImportBindings.has(fnName)) continue;
              const fnSrc = readFileSync(join(benchDir, f), "utf8").replace(/^\s*export\s+/, "");
              existingHelperNames.add(fnName);
              autoImportEntries.push({
                lens: { name: fnName, code: fnSrc, imports: [], importBindings: [], updatedAt: Date.now() } as any,
                firstUseWorkspace: false,
              });
            }
          }
        } catch {}
      }

      if (effectiveInterpreter === "node" || effectiveInterpreter === "python3") {
        if (isRestrictedCall && effectiveInterpreter === "python3") {
          throw new Error("Read-only subagent cannot spawn unrestricted python3; use default v8");
        }
        const dir = typeof session?.root === "string" && session.root ? session.root : tmpdir();
        const ext = effectiveInterpreter === "node" ? "mjs" : "py";
        const nodeNotebookOpts: NotebookInjectionOptions | undefined = effectiveInterpreter === "node"
          ? {
            carried: carriedBindings,
            autoHelpers: autoImportEntries.map((e) => e.lens),
            enableNotebook: hasNotebookVars || carriedBindings.length > 0,
            userImportBindings,
          }
          : undefined;
        let scriptContent: string;
        try {
          scriptContent = effectiveInterpreter === "node"
            ? prepareNodeSource(String(precompiledCode ?? userCode ?? ""), nodeNotebookOpts)
            : String(userCode ?? "");
        } catch (error) {
          throw enrichThrownCodemodeFailure(session, userCode, error, 0, existingCellId, { cellStore, interpreter: effectiveInterpreter, cwd: cwdOverride, data: effectiveData });
        }
        const effectiveCwd = resolvedEffectiveCwd;
        const runtimeBin = effectiveInterpreter === "node"
          ? process.execPath
          : resolvePythonRuntimeBin(effectiveCwd);

        const prepareNodeNbFiles = (): { nbInPath?: string; nbOutPath?: string } => {
          if (effectiveInterpreter !== "node" && effectiveInterpreter !== "python3") return {};
          let nbInPath: string | undefined;
          if (carriedBindings.length > 0) {
            const manifest: Record<string, unknown> = {};
            const sidecarDir = join(sharedStore.dir, "nb-sidecars");
            for (const b of carriedBindings) {
              if (b.sidecarFile) {
                manifest[b.name] = { kind: "sidecar", path: join(sidecarDir, b.sidecarFile) };
              } else {
                manifest[b.name] = { kind: "inline", value: b.value };
              }
            }
            nbInPath = join(dir, `cm-nbin-${randomUUID()}.json`);
            writeFileSync(nbInPath, JSON.stringify(manifest), { mode: 0o600 });
          }
          const nbOutPath = (effectiveInterpreter === "python3" || hasNotebookVars || carriedBindings.length > 0)
            ? join(dir, `cm-nbout-${randomUUID()}.json`)
            : undefined;
          return { nbInPath, nbOutPath };
        };

        const flushNodeNbOut = (cellId: string | undefined, nbOutPath: string | undefined) => {
          if (!cellId || !nbOutPath || !existsSync(nbOutPath)) return;
          try {
            const raw = JSON.parse(readFileSync(nbOutPath, "utf8"));
            if (raw && typeof raw === "object" && !Array.isArray(raw)) {
              sharedStore.recordNotebookCell({
                cellId,
                projectRoot,
                startedAt,
                completedAt: Date.now(),
                rawVars: raw as Record<string, unknown>,
              });
            }
          } catch {}
        };

        const canUseBridge = typeof ctx?.retainToolCalls === "function"
          && typeof ctx?.executeTool === "function"
          && typeof session?.executeCodemode === "function";

        if (canUseBridge) {
          const rootId = typeof ctx.toolCallId === "string" && ctx.toolCallId ? ctx.toolCallId : id;
          let activeBridgedOwnedSignal: AbortSignal | undefined;
          const bridgedLspCollector = createSubCallLspCollector();
          const bridgedVerifyCollector = createSubCallVerifyCollector();
          const execCtx = buildCodemodeExecContext(ctx, {
            cwdOverride,
            rootId,
            capabilityLedger,
            session,
            replay: replayController,
            codemodeStateDir: sharedStore.dir,
            evidenceStore,
            getSelfJobId: () => (activeBridgedOwnedSignal ? findSelfJobId(session, activeBridgedOwnedSignal) : undefined),
          });
          ensureStoreBridgeOps();
          let lease: any;
          return session.executeCodemode({ background }, signal, async (ownedSignal: AbortSignal, publish: any) => {
            activeBridgedOwnedSignal = ownedSignal;
            lease = ctx.retainToolCalls();
            options.retainRoot?.(rootId);
            const cellId = existingCellId ?? (typeof userCode === "string" ? saveNewCell(cellStore, userCode, effectiveInterpreter, cwdOverride, effectiveData) : undefined);
            activeReplayCellId = cellId;
            if (cellId && !resume) replayJournal.reset(cellId);
            const scriptPath = join(dir, `cm-exec-${randomUUID()}.${ext}`);
            writeFileSync(scriptPath, scriptContent, { mode: 0o600 });
            const clientPath = effectiveInterpreter === "node" ? writeNodeBridgeClient(dir) : undefined;
            const pythonBridgeDir = effectiveInterpreter === "python3" ? writePythonBridgeDir(dir) : undefined;
            const { nbInPath, nbOutPath } = prepareNodeNbFiles();
            let dataPath: string | undefined;
            if (effectiveData !== undefined) {
              dataPath = join(dir, `cm-data-${randomUUID()}.json`);
              writeFileSync(dataPath, JSON.stringify(effectiveData), { mode: 0o600 });
            }
            const cleanupFiles = () => {
              try { unlinkSync(scriptPath); } catch {}
              if (clientPath) { try { unlinkSync(clientPath); } catch {} }
              if (pythonBridgeDir) { try { rmSync(pythonBridgeDir, { recursive: true, force: true }); } catch {} }
              if (dataPath) { try { unlinkSync(dataPath); } catch {} }
              if (nbInPath) { try { unlinkSync(nbInPath); } catch {} }
              if (nbOutPath) { try { unlinkSync(nbOutPath); } catch {} }
            };
            let bridgeHandle: Awaited<ReturnType<typeof startCodemodeSocketBridge>> | undefined;
            const emittedImages: Array<{ type: "image"; data: string; mimeType: string }> = [];
            try {
              if (!lease?.signal || typeof lease.release !== "function" || typeof lease.collectUnreported !== "function") {
                throw new Error("Retained tool-call API does not match Shell's staged contract");
              }
              const combinedSignal = AbortSignal.any([ownedSignal, lease.signal]);
              bridgeHandle = await startCodemodeSocketBridge({
                ctx: execCtx,
                signal: combinedSignal,
                getBridge: getCodemodeBridge,
                resolveBridgeOp: (op) => resolveBridgeHandler(getCodemodeBridge(), op),
                sharedStore,
                capabilityLedger,
                lspCollector: bridgedLspCollector,
                verifyCollector: bridgedVerifyCollector,
                callKey: rootId,
                getSelfJobId: () => findSelfJobId(session, ownedSignal),
                onEmitImage: (blk) => { emittedImages.push(blk); },
                replayBridgeCall: async (op, opArgs, runOp) => {
                  if (!isReadOnlyReplayBridgeOp(op)) return runOp();
                  const callIndex = replayController.nextCallIndex();
                  const keyName = `bridge:${op}`;
                  const argsHash = hashToolArgs(opArgs ?? {});
                  if (replayController.resume && cellId) {
                    const hit = replayJournal.lookup(cellId, callIndex, keyName, argsHash);
                    if (hit.hit) {
                      replayController.onReplayed();
                      return hit.result;
                    }
                  }
                  const val = await runOp();
                  if (cellId) replayJournal.record(cellId, { callIndex, toolName: keyName, argsHash, result: val });
                  return val;
                },
              });
              const proc = await runBridgedInterpreterProcess({
                interpreter: effectiveInterpreter,
                runtimeBin,
                scriptPath,
                clientPath,
                pythonBridgeDir,
                cwd: effectiveCwd,
                signal: combinedSignal,
                socketPath: bridgeHandle.socketPath,
                token: bridgeHandle.token,
                dataPath,
                storePath: sharedStore.filePath,
                cellId,
                nbInPath,
                nbOutPath,
                background: Boolean(background),
                readOnly: isRestrictedCall,
                ...(isRestrictedCall
                  ? {
                      allowedReadRoots: [
                        effectiveCwd,
                        scriptPath,
                        ...(clientPath ? [clientPath] : []),
                        ...(dataPath ? [dataPath] : []),
                        ...(nbInPath ? [nbInPath] : []),
                        ...(nbOutPath ? [nbOutPath] : []),
                        sharedStore.dir,
                      ],
                      allowedWriteRoots: [
                        ...(nbOutPath ? [nbOutPath] : []),
                        sharedStore.dir,
                      ],
                    }
                  : {}),
                publish,
              });
              // Drain all in-flight socket requests before reading capability counts or releasing lease.
              await bridgeHandle.close();
              bridgeHandle = undefined;
              flushNodeNbOut(cellId, nbOutPath);
              const bridgedSubCallLsp = bridgedLspCollector.snapshot();
              const bridgedSubCallVerifyOk = bridgedVerifyCollector.snapshot();
              const status = proc.cancelled ? "cancelled" : proc.exitCode === 0 ? "completed" : "failed";
              const cleanOutput = stripAnsiSgr(proc.output);
              const rawResult: any = {
                content: [{ type: "text", text: cleanOutput }, ...emittedImages],
                structuredContent: {
                  output: cleanOutput,
                  exitCode: proc.exitCode,
                  status,
                  interpreter: effectiveInterpreter,
                  ...(!proc.cancelled && proc.exitCode === 0 && bridgedSubCallVerifyOk ? { subCallVerifyOk: true } : {}),
                },
                details: {
                  status,
                  exitCode: proc.exitCode,
                  interpreter: effectiveInterpreter,
                  ...(clonedFrom ? { clonedFrom } : {}),
                  ...(bridgedSubCallLsp ? { subCallLsp: bridgedSubCallLsp } : {}),
                  ...(!proc.cancelled && proc.exitCode === 0 && bridgedSubCallVerifyOk ? { subCallVerifyOk: true } : {}),
                },
                isError: proc.cancelled || proc.exitCode !== 0,
              };
              const capped = enforceCodemodeOutputCap(rawResult, evidenceStore);
              attachCapabilityMetadata(capped, capabilityLedger, rootId);
              if (capped.isError) return enrichCodemodeFailure(session, userCode, capped, 0, cellId, { cellStore, evidenceStore, interpreter: effectiveInterpreter, cwd: effectiveCwd, sessionId: safeSessionId(ctx), wasPatched });
              if (cellId) cellStore.markOutcome(cellId, true);
              if (effectiveInterpreter === "python3" || !scriptContent.includes("__jeitoTopReturn")) {
                const parsedOut = tryParseJsonReturnValue(cleanOutput);
                if (parsedOut.ok) sharedStore.persistReturnValue(cellId, parsedOut.value);
              }
              const savedHelpers = persistExportedHelpers();
              applyPostRunMetadata(capped, cellId, savedHelpers);
              const helperSessKey = safeSessionId(ctx) || fallbackSessionKey;
              const helperHint = maybeReusableHelperHint(helperSessKey, userCode, cellId, wasPatched, Boolean(existingCellId));
              if (helperHint && capped?.details && typeof capped.details === "object") {
                capped.details.reusableHelperHint = helperHint;
              }
              return attachCellMetadata(capped, cellId, wasPatched, evidenceStore, userCode, helperHint ? [helperHint] : undefined);
            } catch (error) {
              flushNodeNbOut(cellId, nbOutPath);
              capabilityLedger.clearCall(rootId);
              throw enrichThrownCodemodeFailure(session, userCode, error, 0, cellId, { cellStore, interpreter: effectiveInterpreter, cwd: cwdOverride });
            } finally {
              try { await bridgeHandle?.close(); } catch {}
              cleanupFiles();
              try { await lease?.release?.(); }
              finally { options.releaseRoot?.(rootId); }
            }
          }, {
            onUpdate,
            foregroundWaitSeconds: options.foregroundWaitSeconds ?? CODEMODE_FOREGROUND_WAIT_SECONDS,
            collectNativeCalls: (baseUsage: any) => lease ? lease.collectUnreported(baseUsage) : { usage: baseUsage },
          });
        }

        // Legacy standalone fallback when ctx.retainToolCalls / ctx.executeTool are omitted (e.g. minimal mock tests).
        if (isRestrictedCall) {
          throw new Error(`Read-only subagent cannot run unbridged interpreter "${effectiveInterpreter}"; use default v8`);
        }
        if (typeof session?.executeBash !== "function") {
          throw new Error(`Codemode interpreter "${effectiveInterpreter}" requires ShellSession.executeBash`);
        }
        const cellId = existingCellId ?? (typeof userCode === "string" ? saveNewCell(cellStore, userCode, effectiveInterpreter, cwdOverride, effectiveData) : undefined);
        const scriptPath = join(dir, `cm-exec-${randomUUID()}.${ext}`);
        writeFileSync(scriptPath, scriptContent, { mode: 0o600 });
        const clientPath = effectiveInterpreter === "node" ? writeNodeBridgeClient(dir) : undefined;
        const pythonBridgeDir = effectiveInterpreter === "python3" ? writePythonBridgeDir(dir) : undefined;
        const { nbInPath, nbOutPath } = prepareNodeNbFiles();
        let dataPath: string | undefined;
        if (effectiveData !== undefined) {
          dataPath = join(dir, `cm-data-${randomUUID()}.json`);
          writeFileSync(dataPath, JSON.stringify(effectiveData), { mode: 0o600 });
        }
        const cleanupFiles = () => {
          try { unlinkSync(scriptPath); } catch {}
          if (clientPath) { try { unlinkSync(clientPath); } catch {} }
          if (pythonBridgeDir) { try { rmSync(pythonBridgeDir, { recursive: true, force: true }); } catch {} }
          if (dataPath) { try { unlinkSync(dataPath); } catch {} }
          if (nbInPath) { try { unlinkSync(nbInPath); } catch {} }
          if (nbOutPath) { try { unlinkSync(nbOutPath); } catch {} }
        };
        const envParts: string[] = [
          `JEITO_STORE_PATH=${shellQuote(sharedStore.filePath)}`,
          `JEITO_SCRIPT_PATH=${shellQuote(scriptPath)}`,
        ];
        if (cellId) envParts.push(`JEITO_CELL_ID=${shellQuote(cellId)}`);
        if (background) envParts.push("JEITO_BG=1");
        if (dataPath) envParts.push(`JEITO_DATA_PATH=${shellQuote(dataPath)}`);
        if (nbInPath) envParts.push(`JEITO_NB_IN_PATH=${shellQuote(nbInPath)}`);
        if (nbOutPath) envParts.push(`JEITO_NB_OUT_PATH=${shellQuote(nbOutPath)}`);
        if (pythonBridgeDir) {
          const pyPath = process.env.PYTHONPATH ? `${pythonBridgeDir}:${process.env.PYTHONPATH}` : pythonBridgeDir;
          envParts.push(`PYTHONPATH=${shellQuote(pyPath)}`);
        }
        const envPrefix = `${envParts.join(" ")} `;
        const bgNodeTsFlag = runtimeBin === process.execPath && process.allowedNodeEnvironmentFlags.has("--experimental-transform-types")
          ? "--experimental-transform-types"
          : "--experimental-strip-types";
        const command = effectiveInterpreter === "node"
          ? `${envPrefix}${shellQuote(runtimeBin)} --no-warnings ${bgNodeTsFlag} --import ${shellQuote(clientPath!)} ${shellQuote(scriptPath)}`
          : `${envPrefix}${shellQuote(runtimeBin)} ${pythonBridgeDir ? `${shellQuote(join(pythonBridgeDir, "_jeito_runner.py"))} ` : ""}${shellQuote(scriptPath)}`;
        let result: any;
        try {
          result = await session.executeBash(
            {
              command,
              mode: "raw",
              background,
              ...(background ? {} : { wait: options.foregroundWaitSeconds ?? CODEMODE_FOREGROUND_WAIT_SECONDS }),
              ...(cwdOverride ? { cwd: cwdOverride } : {}),
            },
            signal,
            ctx,
            { onUpdate, insideCodemode: true, previewMaxBytes: getCodemodeMaxOutputBytes() * 2 },
          );
        } catch (error) {
          flushNodeNbOut(cellId, nbOutPath);
          cleanupFiles();
          throw enrichThrownCodemodeFailure(session, userCode, error, 0, cellId, { cellStore, interpreter: effectiveInterpreter, cwd: cwdOverride });
        }
        const stillRunning = result?.details?.status === "running" || result?.details?.backgrounded === true;
        if (!stillRunning) {
          flushNodeNbOut(cellId, nbOutPath);
          cleanupFiles();
          result = stripAnsiFromResult(hydrateSettledInterpreterResult(result));
        } else {
          const jobId = result?.details?.jobId;
          const job = jobId && typeof session?.jobs?.get === "function" ? session.jobs.get(jobId) : undefined;
          if (job?.done && typeof job.done.finally === "function") {
            void job.done.finally(() => { flushNodeNbOut(cellId, nbOutPath); cleanupFiles(); });
          }
          return attachCellMetadata(result, cellId, false);
        }
        const capped = enforceCodemodeOutputCap(result, evidenceStore);
        if (capped?.isError) return enrichCodemodeFailure(session, userCode, capped, 0, cellId, { cellStore, evidenceStore, interpreter: effectiveInterpreter, cwd: effectiveCwd, sessionId: safeSessionId(ctx), wasPatched });
        if (cellId) cellStore.markOutcome(cellId, true);
        if (effectiveInterpreter === "python3" || !scriptContent.includes("__jeitoTopReturn")) {
          const textOut = Array.isArray(capped?.content)
            ? capped.content.filter((b: any) => b?.type === "text" && typeof b.text === "string").map((b: any) => b.text).join("\n")
            : "";
          const parsedOut = tryParseJsonReturnValue(textOut);
          if (parsedOut.ok) sharedStore.persistReturnValue(cellId, parsedOut.value);
        }
        if (clonedFrom && capped?.details && typeof capped.details === "object") {
          capped.details.clonedFrom = clonedFrom;
        }
        const savedHelpers = persistExportedHelpers();
        applyPostRunMetadata(capped, cellId, savedHelpers);
        const helperSessKey = safeSessionId(ctx) || fallbackSessionKey;
        const helperHint = maybeReusableHelperHint(helperSessKey, userCode, cellId, wasPatched, Boolean(existingCellId));
        if (helperHint && capped?.details && typeof capped.details === "object") {
          capped.details.reusableHelperHint = helperHint;
        }
        return attachCellMetadata(capped, cellId, wasPatched, evidenceStore, userCode, helperHint ? [helperHint] : undefined);
      }
      if (typeof ctx?.retainToolCalls !== "function") throw new Error("Codemode continuation requires the public retained-tool-call context API; the installed SDK must not activate this adapter");
      if (typeof ctx.toolCallId !== "string" || !ctx.toolCallId) throw new Error("Codemode continuation requires the SDK context's actual toolCallId; a gateway execution label is not caller identity");
      const rootId = ctx.toolCallId;
      let activeQuickJsOwnedSignal: AbortSignal | undefined;
      const quickJsLspCollector = createSubCallLspCollector();
      const quickJsVerifyCollector = createSubCallVerifyCollector();
      const execCtx = buildCodemodeExecContext(ctx, {
        cwdOverride,
        rootId,
        capabilityLedger,
        session,
        replay: replayController,
        codemodeStateDir: sharedStore.dir,
        evidenceStore,
        lspCollector: quickJsLspCollector,
        verifyCollector: quickJsVerifyCollector,
        getSelfJobId: () => (activeQuickJsOwnedSignal ? findSelfJobId(session, activeQuickJsOwnedSignal) : undefined),
      });
      ensureStoreBridgeOps();
      const storeSnapshot = sharedStore.snapshotForQuickJs();
      const qjsNotebookOpts: NotebookInjectionOptions = {
        carried: carriedBindings,
        autoHelpers: autoImportEntries.map((e) => e.lens),
        enableNotebook: hasNotebookVars || carriedBindings.length > 0,
        alreadyPrecompiled: precompiledCode !== undefined,
      };
      let preparedQuickJs: { code: any; lineOffset: number };
      try {
        preparedQuickJs = typeof userCode === "string"
          ? prepareQuickJsSource(precompiledCode ?? userCode, effectiveData, storeSnapshot, qjsNotebookOpts)
          : { code: userCode, lineOffset: 0 };
      } catch (error) {
        throw enrichThrownCodemodeFailure(session, userCode, error, 0, existingCellId, { isQuickJs: true, cellStore, interpreter: "quickjs", cwd: cwdOverride, data: effectiveData });
      }
      const execParams = typeof userCode === "string" ? { ...execNativeParams, code: preparedQuickJs.code } : execNativeParams;
      let lease: any;
      return session.executeCodemode({ background }, signal, async (ownedSignal: AbortSignal, publish: any) => {
        activeQuickJsOwnedSignal = ownedSignal;
        lease = ctx.retainToolCalls();
        options.retainRoot?.(rootId);
        const cellId = existingCellId ?? (typeof userCode === "string" ? saveNewCell(cellStore, userCode, "quickjs", cwdOverride, effectiveData) : undefined);
        activeReplayCellId = cellId;
        if (cellId && !resume) replayJournal.reset(cellId);
        const runState: { cellId: string; sharedStore: CodemodeSharedStore; hasCaptured: boolean; flushedNbVars?: Record<string, unknown> } | undefined = cellId
          ? { cellId, sharedStore, hasCaptured: false }
          : undefined;
        if (runState) {
          activeQuickJsRuns.set(rootId, runState);
          latestQuickJsRun = runState;
        }
        try {
          if (!lease?.signal || typeof lease.release !== "function" || typeof lease.collectUnreported !== "function") throw new Error("Retained tool-call API does not match Shell's staged contract");
          let result;
          try {
            result = await native.execute(id, execParams, AbortSignal.any([ownedSignal, lease.signal]), publish, execCtx);
          } catch (error) {
            capabilityLedger.clearCall(rootId);
            throw enrichThrownCodemodeFailure(session, userCode, error, preparedQuickJs.lineOffset, cellId, { isQuickJs: true, cellStore, interpreter: "quickjs", cwd: cwdOverride });
          }
          const capped = enforceCodemodeOutputCap(result, evidenceStore, { hasBridge: true });
          attachCapabilityMetadata(capped, capabilityLedger, rootId);
          const qjsSubCallLsp = quickJsLspCollector.snapshot();
          const qjsSubCallVerifyOk = quickJsVerifyCollector.snapshot();
          if (qjsSubCallLsp && capped && typeof capped === "object") {
            if (!capped.details || typeof capped.details !== "object") capped.details = {};
            capped.details.subCallLsp = qjsSubCallLsp;
          }
          if (qjsSubCallVerifyOk && !capped?.isError && capped && typeof capped === "object") {
            if (!capped.details || typeof capped.details !== "object") capped.details = {};
            capped.details.subCallVerifyOk = true;
            if (capped.structuredContent && typeof capped.structuredContent === "object") {
              capped.structuredContent.subCallVerifyOk = true;
            }
          }
          if (capped?.isError) return enrichCodemodeFailure(session, userCode, capped, preparedQuickJs.lineOffset, cellId, { isQuickJs: true, cellStore, evidenceStore, interpreter: "quickjs", cwd: resolvedEffectiveCwd, sessionId: safeSessionId(ctx), wasPatched });
          if (cellId) cellStore.markOutcome(cellId, true);
          if (runState && !runState.hasCaptured) {
            const fallbackVal = extractQuickJsFallbackJsonReturn(capped);
            if (fallbackVal.ok) sharedStore.persistReturnValue(cellId, fallbackVal.value);
          }
          if (clonedFrom && capped?.details && typeof capped.details === "object") {
            capped.details.clonedFrom = clonedFrom;
          }
          const savedHelpers = persistExportedHelpers();
          applyPostRunMetadata(capped, cellId, savedHelpers);
          const helperSessKey = safeSessionId(ctx) || fallbackSessionKey;
          const helperHint = maybeReusableHelperHint(helperSessKey, userCode, cellId, wasPatched, Boolean(existingCellId));
          if (helperHint && capped?.details && typeof capped.details === "object") {
            capped.details.reusableHelperHint = helperHint;
          }
          return attachCellMetadata(capped, cellId, wasPatched, evidenceStore, userCode, helperHint ? [helperHint] : undefined);
        } finally {
          if (runState?.flushedNbVars && Object.keys(runState.flushedNbVars).length > 0) {
            sharedStore.recordNotebookCell({
              cellId: runState.cellId,
              projectRoot,
              startedAt,
              completedAt: Date.now(),
              rawVars: runState.flushedNbVars,
            });
          }
          activeQuickJsRuns.delete(rootId);
          if (latestQuickJsRun === runState) latestQuickJsRun = undefined;
          // The SDK lease owns its pending-call drain, counters and sequential queue.
          try { await lease?.release?.(); }
          finally { options.releaseRoot?.(rootId); }
        }
      }, {
        onUpdate,
        foregroundWaitSeconds: options.foregroundWaitSeconds ?? CODEMODE_FOREGROUND_WAIT_SECONDS,
        collectNativeCalls: (baseUsage: any) => lease ? lease.collectUnreported(baseUsage) : { usage: baseUsage },
      });
    },
    reachesTools(rawInput: any) {
      const input = normalizeCodemodeArgs(rawInput) as any;
      const actions: string[] = Array.isArray(input?.action) ? input.action : [];
      if (actions.includes("list") || actions.includes("show") || (actions.includes("clone") && !actions.includes("run"))) {
        return [];
      }
      let effectiveInput = input;
      if (typeof input?.code !== "string" && typeof input?.id === "string" && input.id.trim()) {
        const cellStore = resolveCellStore();
        const rawId = input.id.trim();
        const lookupId = rawId.includes(":") ? rawId.split(":")[0]!.trim() : rawId;
        const cell = lookupCellRecord(lookupId, cellStore, session);
        if (!cell) return "all";
        effectiveInput = { ...input, code: cell.code, interpreter: input.interpreter ?? cell.interpreter };
      }
      let effectiveBody: string | undefined;
      let wasPatched = false;
      if (typeof effectiveInput?.code === "string") {
        const cellStore = resolveCellStore();
        const stripped = stripOuterFence(effectiveInput.code);
        const directive = BACKGROUND_DIRECTIVE.exec(stripped);
        const body = directive ? stripped.slice(directive[0].length) : stripped;
        effectiveBody = body;
        const patchTargetId = codemodePatchCellId(body);
        if (patchTargetId) {
          wasPatched = true;
          const targetCell = lookupCellRecord(patchTargetId, cellStore, session);
          if (!effectiveInput.interpreter && targetCell?.interpreter) {
            effectiveInput = { ...effectiveInput, interpreter: targetCell.interpreter };
          }
          try {
            effectiveBody = expandCodemodePatch(body, (cellId: string) => lookupCellRecord(cellId, cellStore, session)?.code);
          } catch { return "all"; }
        }
      }
      if (effectiveInput?.interpreter === "v8" || effectiveInput?.interpreter === "node" || effectiveInput?.interpreter === "python3" || (!effectiveInput?.interpreter && options.defaultInterpreter === "v8")) {
        const code = typeof effectiveBody === "string" ? effectiveBody : (typeof effectiveInput?.code === "string" ? effectiveInput.code : "");
        if (/\b(?:tools|jeito|s1|spill|frames|graph|docs|code|verify|tx|web|probe|ego|sessions|delta|intent)\b|(?<![.$\w])(?:read|grep|find|ls|refs|diff|docs_search|edit|write|lsp_validate|jobs)\s*\(/.test(code)) {
          return "all";
        }
        return ["bash"];
      }
      if (typeof effectiveBody === "string") {
        let effective = effectiveBody;
        try {
          effective = transpileCodemodeRawLiterals(effective);
        } catch {
          return "all";
        }
        const usesPrelude = PRELUDE_TOOL_RE.test(effective);
        const probe = usesPrelude ? injectCodemodePrelude(effective) : effective;
        const base = native.reachesTools?.({ ...effectiveInput, code: probe });
        if (base === undefined) return wasPatched ? "all" : undefined;
        if (base === "all") return "all";
        if (Array.isArray(base)) {
          const extras: string[] = [];
          if (BRIDGE_NS_RE.test(effective) || TX_NS_RE.test(effective) || FS_BRIDGE_RE.test(effective) || NAV_FALLBACK_VERB_RE.test(effective) || STORE_GLOBAL_RE.test(effective)) extras.push("__jeito_rt");
          if (TX_NS_RE.test(effective) || /\b(?:frames|spill)\s*\.\s*pipe\b|\bprobe\s*\.\s*promote\b/.test(effective)) extras.push("edit", "write");
          for (const [re, toolName] of SHORTHAND_VERB_RE) {
            if (re.test(effective)) extras.push(toolName);
          }
          if (extras.length === 0) return base;
          const merged = [...base];
          for (const toolName of extras) {
            if (!merged.includes(toolName)) merged.push(toolName);
          }
          return merged;
        }
        return base;
      }
      return native.reachesTools?.(effectiveInput);
    },
  };
  Object.defineProperty(adapterTool, CODEMODE_CELL_STORE_RESOLVER_KEY, {
    value: resolveCellStore,
    enumerable: false,
    configurable: true,
  });
  installScratchCellBridge({
    session,
    resolveCellStore,
    runCodemodeCell: runSavedCodemodeCellById,
    ...(typeof session?.executeBash === "function"
      ? {
        runBashCell: async (cellId: string, runOpts: { cwd?: string; ctx?: any; signal?: AbortSignal }) =>
          session.executeBash(
            { id: cellId, action: ["run"], ...(runOpts.cwd ? { cwd: runOpts.cwd } : {}) },
            runOpts.signal,
            runOpts.ctx,
          ),
      }
      : {}),
  });
  return adapterTool;
}

export const SCRATCH_CELL_BRIDGE_KEY = Symbol.for("pi.jeito.scratchCellBridge.v1");
export const CODEMODE_CELL_STORE_RESOLVER_KEY = Symbol.for("pi.jeito.codemodeCellStoreResolver.v1");

export interface ScratchCellReadResult {
  ok: true;
  id: string;
  kind: "cm" | "sh";
  code: string;
  hash: string;
  interpreter?: string;
  cwd?: string;
}

export interface ScratchCellBridge {
  readCell(rawId: string, ctx?: any): ScratchCellReadResult | { ok: false; notFound?: boolean; error: string };
  patchCell(params: {
    id: string;
    expectedHash: string;
    patchBody: string;
    allowSyntax?: boolean;
    verify?: string;
    cwd?: string;
    ctx?: any;
    signal?: AbortSignal;
  }): Promise<{
    ok: boolean;
    id: string;
    beforeId: string;
    beforeHash?: string;
    hash?: string;
    kind: "cm" | "sh";
    code?: string;
    lines?: number;
    interpreter?: string;
    text: string;
    error?: string;
    stale?: boolean;
    verify?: {
      ok: boolean;
      status: "ok" | "failed";
      exitCode: number | null;
      output: string;
    };
  }>;
}

export function installScratchCellBridge(opts: {
  session: any;
  resolveCellStore?: (ctx?: any) => CodemodeCellStore;
  runCodemodeCell?: (cellId: string, runOpts: { cwd?: string; ctx?: any; signal?: AbortSignal }) => Promise<any>;
  runBashCell?: (cellId: string, runOpts: { cwd?: string; ctx?: any; signal?: AbortSignal }) => Promise<any>;
}): ScratchCellBridge {
  const SCRATCH_ID_RE = /^(cm|sh)-(\d+)$/i;
  const ALLOW_SYNTAX_LINE_RE = /^[ \t]*(?:ALLOW|FORCE)[ \t]+SYNTAX[ \t]*$/i;
  const extractToolText = (res: any): string => {
    if (!res) return "";
    if (typeof res === "string") return res;
    if (Array.isArray(res.content)) {
      return res.content
        .filter((b: any) => b && b.type === "text" && typeof b.text === "string")
        .map((b: any) => b.text)
        .join("\n");
    }
    if (typeof res.output === "string") return res.output;
    return "";
  };
  const getStore = (ctx?: any): CodemodeCellStore | undefined => {
    try {
      if (opts.resolveCellStore) return opts.resolveCellStore(ctx);
      return getCodemodeCellStore(opts.session, ctx);
    } catch {
      return undefined;
    }
  };
  const bridge: ScratchCellBridge = {
    readCell(rawId: string, ctx?: any) {
      const clean = String(rawId ?? "").trim().toLowerCase();
      const m = SCRATCH_ID_RE.exec(clean);
      if (!m) {
        return { ok: false, notFound: true, error: `Invalid scratch cell id: ${rawId}` };
      }
      const kind = m[1]!.toLowerCase() as "cm" | "sh";
      if (kind === "cm") {
        const store = getStore(ctx);
        const rec = store?.get(clean);
        const code = rec?.code ?? opts.session?.getCodemodeCell?.(clean);
        if (typeof code !== "string") {
          return { ok: false, notFound: true, error: `Unknown codemode scratch cell: ${clean}` };
        }
        return {
          ok: true,
          id: clean,
          kind: "cm",
          code,
          hash: computeCellHash(code),
          ...(rec?.interpreter ? { interpreter: rec.interpreter } : {}),
          ...(rec?.cwd ? { cwd: rec.cwd } : {}),
        };
      }
      try {
        const sid = ctx?.sessionManager?.getSessionId?.();
        if (sid && typeof opts.session?.setSessionId === "function") {
          opts.session.setSessionId(sid);
        }
      } catch {}
      const bodyRec = opts.session?.bodies?.get?.(clean);
      if (!bodyRec || typeof bodyRec.body !== "string") {
        return { ok: false, notFound: true, error: `Unknown bash scratch cell: ${clean}` };
      }
      return {
        ok: true,
        id: clean,
        kind: "sh",
        code: bodyRec.body,
        hash: computeCellHash(bodyRec.body),
      };
    },
    async patchCell(params) {
      const cleanId = String(params.id ?? "").trim().toLowerCase();
      const cur = bridge.readCell(cleanId, params.ctx);
      const kind: "cm" | "sh" = cleanId.startsWith("sh-") ? "sh" : "cm";
      if (!cur.ok) {
        return { ok: false, id: cleanId, beforeId: cleanId, kind, error: cur.error, text: cur.error };
      }
      const want = String(params.expectedHash ?? "").trim().toUpperCase();
      if (!want || (cur.hash !== want && !cur.hash.startsWith(want))) {
        const curLines = cur.code.split(/\r?\n/);
        const ctxExcerpt = formatPatchErrorContext(cleanId, curLines, cur.hash, 1);
        const msg = `Stale scratch cell hash for ${cleanId}: expected #${want || "(none)"}, actual #${cur.hash}.\n${ctxExcerpt}`;
        return {
          ok: false,
          stale: true,
          id: cleanId,
          beforeId: cleanId,
          beforeHash: cur.hash,
          hash: cur.hash,
          kind: cur.kind,
          error: msg,
          text: msg,
        };
      }
      let sawAllowSyntax = false;
      const bodyLines = String(params.patchBody ?? "").split(/\r?\n/);
      const filteredBodyLines = bodyLines.filter((line) => {
        if (ALLOW_SYNTAX_LINE_RE.test(line)) {
          sawAllowSyntax = true;
          return false;
        }
        return true;
      });
      const cleanedBody = filteredBodyLines.join("\n");
      const effectiveAllowSyntax = Boolean(params.allowSyntax || sawAllowSyntax);
      let merged: string;
      let touchedHunks: TouchedPatchHunk[];
      try {
        const applied = applyCodemodePatchBodyWithMeta(cleanId, cur.code, cleanedBody);
        merged = applied.code;
        touchedHunks = applied.touchedHunks;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          id: cleanId,
          beforeId: cleanId,
          beforeHash: cur.hash,
          hash: cur.hash,
          kind: cur.kind,
          error: msg,
          text: msg,
        };
      }
      if (cur.kind === "cm" && !effectiveAllowSyntax) {
        if (cur.interpreter === "python3") {
          const pyRes = spawnSync("python3", ["-c", "import ast, sys; ast.parse(sys.stdin.read())"], {
            input: merged,
            encoding: "utf8",
            timeout: 3000,
          });
          if (pyRes.status !== 0 && !pyRes.error) {
            const pyErr = (pyRes.stderr || pyRes.stdout || "Python syntax error").trim();
            const msg = `Pre-exec syntax check rejected patch to ${cleanId}: ${pyErr}\nOriginal ${cleanId} was NOT modified.`;
            return {
              ok: false,
              id: cleanId,
              beforeId: cleanId,
              beforeHash: cur.hash,
              hash: cur.hash,
              kind: cur.kind,
              error: msg,
              text: msg,
            };
          }
        } else {
          try {
            validatePatchedJsTsSyntax(merged, cleanId, touchedHunks);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return {
              ok: false,
              id: cleanId,
              beforeId: cleanId,
              beforeHash: cur.hash,
              hash: cur.hash,
              kind: cur.kind,
              error: msg,
              text: msg,
            };
          }
        }
      }
      let newId: string;
      let savedCode: string;
      let newHash: string;
      let interp = cur.interpreter;
      if (cur.kind === "cm") {
        const store = getStore(params.ctx);
        const prevRec = store?.get(cleanId);
        interp = prevRec?.interpreter ?? cur.interpreter ?? "v8";
        const effectiveCellCwd = params.cwd ?? prevRec?.cwd ?? cur.cwd;
        if (store) {
          const saved = store.save(merged, {
            interpreter: interp as any,
            ...(effectiveCellCwd ? { cwd: effectiveCellCwd } : {}),
            ...(prevRec?.data !== undefined ? { data: prevRec.data } : {}),
            isTakenId: (candidate: string) => Boolean(opts.session?.getCodemodeCell?.(candidate)),
          });
          newId = saved.id;
        } else {
          newId = `cm-${Date.now()}`;
        }
        opts.session?.saveCodemodeCell?.(newId, merged);
        savedCode = merged;
        newHash = computeCellHash(savedCode);
      } else {
        if (typeof opts.session?.makeBody !== "function") {
          const msg = "Bash scratch cell store unavailable; cannot save patched sh-N cell.";
          return { ok: false, id: cleanId, beforeId: cleanId, beforeHash: cur.hash, hash: cur.hash, kind: "sh", error: msg, text: msg };
        }
        const saved = opts.session.makeBody(merged, { save: true, clonedFrom: cleanId });
        newId = saved.id;
        savedCode = saved.body;
        newHash = computeCellHash(savedCode);
      }
      const savedLines = savedCode.replace(/\r\n?/g, "\n").split("\n");
      if (savedLines.length > 1 && savedLines[savedLines.length - 1] === "") savedLines.pop();
      const previewLines = savedLines.length <= 40
        ? savedLines.map((l, i) => `${i + 1}:${l}`)
        : (() => {
          const focus = touchedHunks[0]?.start ?? 1;
          const from = Math.max(1, focus - 6);
          const to = Math.min(savedLines.length, focus + 12);
          return savedLines.slice(from - 1, to).map((l, i) => `${from + i}:${l}`);
        })();
      let replyText = `[${newId}#${newHash}] patched from ${cleanId}#${cur.hash} (${savedLines.length} line${savedLines.length === 1 ? "" : "s"})\n${previewLines.join("\n")}`;
      let verifyOut: { ok: boolean; status: "ok" | "failed"; exitCode: number | null; output: string } | undefined;
      const verifyMode = typeof params.verify === "string" ? params.verify.trim().toLowerCase() : "";
      if ((verifyMode === "run" || verifyMode === "auto") && !params.signal?.aborted) {
        if (cur.kind === "cm" && typeof opts.runCodemodeCell === "function") {
          try {
            const runRes = await opts.runCodemodeCell(newId, { cwd: params.cwd ?? cur.cwd, ctx: params.ctx, signal: params.signal });
            const output = extractToolText(runRes);
            const ok = !runRes?.isError;
            verifyOut = { ok, status: ok ? "ok" : "failed", exitCode: ok ? 0 : 1, output };
            replyText += `\n\nVerify (${verifyMode} → ${newId}): ${ok ? "ok" : "failed"}${output ? `\n${output}` : ""}`;
          } catch (runErr) {
            const output = runErr instanceof Error ? runErr.message : String(runErr);
            verifyOut = { ok: false, status: "failed", exitCode: 1, output };
            replyText += `\n\nVerify (${verifyMode} → ${newId}): failed\n${output}`;
          }
        } else if (cur.kind === "sh" && typeof opts.runBashCell === "function") {
          try {
            const runRes = await opts.runBashCell(newId, { cwd: params.cwd, ctx: params.ctx, signal: params.signal });
            const output = extractToolText(runRes);
            const exitCode = typeof runRes?.details?.exitCode === "number"
              ? runRes.details.exitCode
              : (runRes?.isError ? 1 : 0);
            const ok = !runRes?.isError && exitCode === 0;
            verifyOut = { ok, status: ok ? "ok" : "failed", exitCode, output };
            replyText += `\n\nVerify (${verifyMode} → ${newId}): ${ok ? "ok (exit 0)" : `failed (exit ${exitCode})`}${output ? `\n${output}` : ""}`;
          } catch (runErr) {
            const output = runErr instanceof Error ? runErr.message : String(runErr);
            verifyOut = { ok: false, status: "failed", exitCode: 1, output };
            replyText += `\n\nVerify (${verifyMode} → ${newId}): failed\n${output}`;
          }
        }
      }
      return {
        ok: true,
        id: newId,
        beforeId: cleanId,
        beforeHash: cur.hash,
        hash: newHash,
        kind: cur.kind,
        code: savedCode,
        lines: savedLines.length,
        ...(interp ? { interpreter: interp } : {}),
        text: replyText,
        ...(verifyOut ? { verify: verifyOut } : {}),
      };
    },
  };
  (globalThis as Record<symbol, unknown>)[SCRATCH_CELL_BRIDGE_KEY] = bridge;
  return bridge;
}

/** Capture through the public factory. Its closures still use the real extension API. */
export function captureNativeCodemode(pi: any, nativeFactory: (pi: any) => void): any {
  let native: any;
  nativeFactory(new Proxy(pi, { get(target, key) {
    if (key === "registerTool") return (definition: any) => {
      if (definition.name !== "codemode" || native) throw new Error("Native codemode factory changed registration; verify before activation");
      native = definition;
    };
    return Reflect.get(target, key);
  } }));
  if (!native) throw new Error("Native codemode factory did not register codemode");
  return native;
}
