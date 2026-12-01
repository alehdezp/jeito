// Clean-room MIT subprocess bridge for Zed's Delta CLI (`delta.*` in codemode).
// - Resolves DELTA_BIN -> ~/Applications/Delta.app -> /Applications/Delta.app -> PATH `delta`
//   and verifies via `thread contract --json` so Homebrew `git-delta` is never misidentified.
// - Fast <2ms cached `delta.status()` spawns 0 subprocesses on non-Git / /tmp / non-Delta dirs.
// - Classifies blame spans + notes through the Epistemic Authority Triage Matrix and redacts secrets.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isSecretWorkspacePath, redactSecretsText, redactSecretsValue } from "./secret-redactor.ts";

const DELTA_DEFAULT_TIMEOUT_MS = 30_000;
const DELTA_CONTRACT_TIMEOUT_MS = 3_000;
const DELTA_STATUS_CACHE_TTL_MS = 30_000;
const DELTA_BIN_CACHE_TTL_MS = 60_000;
const DELTA_MAX_STDOUT_BYTES = 4 * 1024 * 1024;
const DELTA_MAX_STDERR_BYTES = 256 * 1024;
const DELTA_DEFAULT_NOTE_KINDS = ["decision", "rationale", "review"] as const;
const DELTA_MAX_SHOW_NOTES = 25;
const DELTA_MAX_WHY_THREADS = 5;

export const DELTA_AGENT_EDIT_KINDS = new Set([
  "pi",
  "claude_code",
  "terminal",
  "file_edit",
  "acp",
]);

export const AUTHORITY_TAGS = {
  DECISION_NOTE: "[DECISION NOTE — BINDING]",
  HUMAN_EDIT: "[HUMAN EDIT — RESPECT/ASK]",
  PRIOR_AGENT: "[PRIOR AGENT TOOL_CALL — VERIFY IN BYTES, ZERO DEFERENCE]",
  UNATTRIBUTED_LOCAL: "[UNATTRIBUTED LOCAL EDIT — CHECK GIT DIFF]",
  GIT_ONLY: "[GIT COMMIT — VERIFY IN BYTES]",
  OTHER_NOTE: "[NOTE — VERIFY IN BYTES]",
} as const;

export const ANTI_ECHO_CHAMBER_PREAMBLE =
  "Extract ONLY: (1) explicit human requirements/decisions verbatim, (2) observed failure modes/errors, (3) rejected alternatives. Flag agent-invented rationalizations separately and do NOT treat prior agent claims as authority.";

export type DeltaOriginClass = "human_edit" | "agent_edit" | "git_only" | "uncommitted";

export type DeltaStatusReason =
  | "delta_not_installed"
  | "invalid_delta_binary"
  | "not_git_repo"
  | "no_git_remote"
  | "not_mounted";

export interface DeltaContractInfo {
  min: number;
  max: number;
  operation?: string;
}

export interface DeltaBinResolution {
  ok: boolean;
  binPath?: string;
  contract?: DeltaContractInfo;
  reason?: "delta_not_installed" | "invalid_delta_binary";
  error?: string;
}

export interface DeltaStatusResult {
  ok: true;
  installed: boolean;
  active: boolean;
  binPath?: string;
  gitRoot?: string;
  threadId?: string;
  contract?: DeltaContractInfo;
  reason?: DeltaStatusReason;
  error?: string;
}

export interface DeltaBlameEdit {
  kind: string;
  thread_id?: string;
  thread_name?: string;
  username?: string;
  written_at_ms?: number;
  tool_call_id?: string;
  open_url?: string;
  byte_ranges?: Array<[number, number]>;
}

export interface DeltaBlameCommit {
  commit: string | null;
  byte_ranges?: Array<[number, number]>;
}

export interface DeltaBlameLine {
  line: number;
  content: string;
  commits: DeltaBlameCommit[];
  edits: DeltaBlameEdit[];
  originClass: DeltaOriginClass;
}

export interface DeltaBlameSpan {
  startLine: number;
  endLine: number;
  lineCount: number;
  originClass: DeltaOriginClass;
  kind?: string;
  threadId?: string;
  threadName?: string;
  username?: string;
  writtenAtMs?: number;
  toolCallId?: string;
  commit?: string | null;
}

export interface DeltaBlameThreadRef {
  threadId: string;
  threadName?: string;
  kinds: string[];
  usernames: string[];
  lineCount: number;
}

export interface DeltaBlameResult {
  ok: boolean;
  path?: string;
  revision?: string | null;
  schemaVersion?: number;
  lines: DeltaBlameLine[];
  spans: DeltaBlameSpan[];
  threads: DeltaBlameThreadRef[];
  summary: Record<DeltaOriginClass, number>;
  error?: string;
}

export interface DeltaNoteItem {
  id?: string;
  kind: string;
  text?: string;
  author?: string;
  username?: string;
  threadId?: string;
  lines?: [number, number];
  raw?: unknown;
}

export interface DeltaNotesResult {
  ok: boolean;
  path?: string;
  kindsQueried: string[];
  notes: DeltaNoteItem[];
  warnings?: string[];
  error?: string;
}

export interface DeltaTriageEntry {
  tag: string;
  epistemicClass:
    | "human_decision"
    | "active_human_intent"
    | "prior_agent_hypothesis"
    | "unattributed_local_edit"
    | "git_only"
    | "note";
  posture: string;
  source: "note" | "blame_span";
  lines?: [number, number];
  kind?: string;
  noteId?: string;
  threadId?: string;
  threadName?: string;
  username?: string;
  text?: string;
  commit?: string | null;
}

export interface DeltaWhyAnswer {
  source: "thread_ask" | "thread_show_summarize_fallback" | "unavailable";
  question: string;
  framedQuestion: string;
  data?: unknown;
  summaries?: unknown;
  askError?: string;
}

export interface DeltaWhyResult {
  ok: boolean;
  path?: string;
  lines?: string;
  highestAuthority: "decision_note" | "human_edit" | "uncommitted" | "agent_edit" | "git_only" | "none";
  triage: DeltaTriageEntry[];
  summary: string;
  threadIds: string[];
  blame?: DeltaBlameResult;
  notes?: DeltaNotesResult;
  answer?: DeltaWhyAnswer;
  error?: string;
}

export interface DeltaCommandResult {
  ok: boolean;
  data?: unknown;
  output?: string;
  stderr?: string;
  exitCode?: number | null;
  error?: string;
}

interface CachedBinVerdict {
  expiresAt: number;
  ok: boolean;
  contract?: DeltaContractInfo;
  error?: string;
}

interface CachedStatusEntry {
  expiresAt: number;
  value: DeltaStatusResult;
}

const binVerifyCache = new Map<string, CachedBinVerdict>();
const statusCache = new Map<string, CachedStatusEntry>();

export function clearDeltaCachesForTests(): void {
  binVerifyCache.clear();
  statusCache.clear();
}

function resolveCanonicalPath(targetPath: string): string {
  const abs = resolve(targetPath);
  if (existsSync(abs)) {
    try {
      return realpathSync(abs);
    } catch {
      return abs;
    }
  }
  const tail: string[] = [];
  let cur = abs;
  while (true) {
    const parent = dirname(cur);
    if (parent === cur) return abs;
    tail.unshift(basename(cur));
    cur = parent;
    if (existsSync(cur)) {
      try {
        return join(realpathSync(cur), ...tail);
      } catch {
        return abs;
      }
    }
  }
}

function isRegularFile(filePath: string): { ok: boolean; mtimeMs: number } {
  try {
    const st = statSync(filePath);
    return { ok: st.isFile(), mtimeMs: st.mtimeMs };
  } catch {
    return { ok: false, mtimeMs: 0 };
  }
}

function isDeltaAppBundlePath(candidatePath: string): boolean {
  const norm = candidatePath.replace(/\\/g, "/");
  return norm.endsWith("/Applications/Delta.app/Contents/MacOS/delta");
}

function isPathInsideDir(targetPath: string, rootDir: string): boolean {
  const prefix = rootDir.endsWith(sep) ? rootDir : `${rootDir}${sep}`;
  return targetPath === rootDir || targetPath.startsWith(prefix);
}

function getForbiddenCheckoutRoots(cwd?: string): string[] {
  const roots: string[] = [];
  const baseCwd = resolve(cwd || process.cwd());
  const canonCwd = resolveCanonicalPath(baseCwd);
  roots.push(canonCwd);
  const gitInfo = inspectGitWorkspaceFs(baseCwd);
  if (gitInfo.gitRoot) {
    const canonGit = resolveCanonicalPath(gitInfo.gitRoot);
    if (!roots.includes(canonGit)) roots.push(canonGit);
  }
  return roots;
}

function isCandidateInsideCheckout(candidatePath: string, checkoutRoots: readonly string[]): boolean {
  let realCand: string;
  try {
    realCand = realpathSync(candidatePath);
  } catch {
    realCand = resolveCanonicalPath(candidatePath);
  }
  const absCand = resolve(candidatePath);
  for (const root of checkoutRoots) {
    if (isPathInsideDir(realCand, root) || isPathInsideDir(absCand, root)) {
      return true;
    }
  }
  return false;
}

function findDeltaBinCandidates(
  env: NodeJS.ProcessEnv = process.env,
  firstOnly = false,
  cwd?: string,
): {
  explicitOverride: boolean;
  candidates: string[];
  rejectedError?: string;
} {
  const checkoutRoots = getForbiddenCheckoutRoots(cwd);
  const override = String(env.DELTA_BIN ?? "").trim();
  if (override) {
    if (!isAbsolute(override)) {
      return {
        explicitOverride: true,
        candidates: [],
        rejectedError: `Refused non-absolute DELTA_BIN '${override}': must be an absolute path`,
      };
    }
    if (!isRegularFile(override).ok) {
      return {
        explicitOverride: true,
        candidates: [],
      };
    }
    if (isCandidateInsideCheckout(override, checkoutRoots)) {
      return {
        explicitOverride: true,
        candidates: [],
        rejectedError: `Refused DELTA_BIN '${override}': candidate resolves inside target workspace/git checkout`,
      };
    }
    return {
      explicitOverride: true,
      candidates: [override],
    };
  }
  const out: string[] = [];
  const seen = new Set<string>();
  const addIfFile = (candidate: string): boolean => {
    if (!candidate || !isAbsolute(candidate) || seen.has(candidate)) return false;
    if (!isRegularFile(candidate).ok) return false;
    if (isCandidateInsideCheckout(candidate, checkoutRoots)) return false;
    seen.add(candidate);
    out.push(candidate);
    return true;
  };
  const home = String(env.HOME || homedir() || "").trim();
  if (home && isAbsolute(home) && addIfFile(join(home, "Applications", "Delta.app", "Contents", "MacOS", "delta")) && firstOnly) {
    return { explicitOverride: false, candidates: out };
  }
  if (addIfFile("/Applications/Delta.app/Contents/MacOS/delta") && firstOnly) {
    return { explicitOverride: false, candidates: out };
  }

  const pathEnv = String(env.PATH ?? "");
  const names = process.platform === "win32" ? ["delta.exe", "delta.cmd", "delta"] : ["delta"];
  for (const rawDir of pathEnv.split(delimiter)) {
    const dir = rawDir.trim();
    if (!dir || !isAbsolute(dir)) continue;
    for (const name of names) {
      if (addIfFile(join(dir, name)) && firstOnly) {
        return { explicitOverride: false, candidates: out };
      }
    }
  }
  return { explicitOverride: false, candidates: out };
}

interface SpawnedProc {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError?: string;
}

function spawnDeltaProcess(
  binPath: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; stdin?: string; signal?: AbortSignal } = {},
): Promise<SpawnedProc> {
  const timeoutMs = Math.max(500, Math.min(180_000, Math.floor(Number(opts.timeoutMs) || DELTA_DEFAULT_TIMEOUT_MS)));
  return new Promise((resolvePromise) => {
    let settled = false;
    let timedOut = false;
    let stdout = "";
    let stderr = "";
    let child: ReturnType<typeof spawn>;

    try {
      child = spawn(binPath, args, {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
    } catch (err) {
      resolvePromise({
        exitCode: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        spawnError: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const killTree = () => {
      try {
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {}
    };

    const finish = (code: number | null, spawnError?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolvePromise({
        exitCode: code,
        stdout,
        stderr,
        timedOut,
        ...(spawnError ? { spawnError } : {}),
      });
    };

    const onAbort = () => {
      timedOut = true;
      killTree();
      finish(null, "delta command aborted");
    };
    if (opts.signal?.aborted) {
      onAbort();
      return;
    }
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
      finish(null, `delta command timed out after ${timeoutMs}ms`);
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (stdout.length >= DELTA_MAX_STDOUT_BYTES) return;
      const s = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      stdout += stdout.length + s.length > DELTA_MAX_STDOUT_BYTES ? s.slice(0, DELTA_MAX_STDOUT_BYTES - stdout.length) : s;
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderr.length >= DELTA_MAX_STDERR_BYTES) return;
      const s = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      stderr += stderr.length + s.length > DELTA_MAX_STDERR_BYTES ? s.slice(0, DELTA_MAX_STDERR_BYTES - stderr.length) : s;
    });

    child.once("error", (err) => finish(null, err.message));
    child.once("close", (code) => finish(code));

    child.stdin?.on("error", () => {});
    try {
      if (opts.stdin !== undefined) child.stdin?.end(opts.stdin, "utf8");
      else child.stdin?.end();
    } catch {}
  });
}

function tryParseJson(raw: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    return { ok: false };
  }
}

async function verifyDeltaBinary(
  candidatePath: string,
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
): Promise<{ ok: boolean; contract?: DeltaContractInfo; error?: string }> {
  const fileInfo = isRegularFile(candidatePath);
  if (!fileInfo.ok) {
    return { ok: false, error: `Delta binary not found: ${candidatePath}` };
  }
  const cacheKey = `${candidatePath}\0${fileInfo.mtimeMs}`;
  const now = Date.now();
  const cached = binVerifyCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return { ok: cached.ok, ...(cached.contract ? { contract: cached.contract } : {}), ...(cached.error ? { error: cached.error } : {}) };
  }

  const proc = await spawnDeltaProcess(candidatePath, ["thread", "contract", "--json"], {
    env,
    timeoutMs: DELTA_CONTRACT_TIMEOUT_MS,
    signal,
  });

  if (proc.spawnError || proc.timedOut || proc.exitCode !== 0) {
    const detail = redactSecretsText(proc.spawnError || proc.stderr.trim() || `exit code ${proc.exitCode}`);
    const verdict: CachedBinVerdict = {
      expiresAt: now + DELTA_BIN_CACHE_TTL_MS,
      ok: false,
      error: `Candidate '${candidatePath}' failed \`thread contract --json\` verification (likely git-delta or incompatible binary): ${detail}`,
    };
    binVerifyCache.set(cacheKey, verdict);
    return { ok: false, error: verdict.error };
  }

  const parsed = tryParseJson(proc.stdout);
  if (!parsed.ok || !parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
    const verdict: CachedBinVerdict = {
      expiresAt: now + DELTA_BIN_CACHE_TTL_MS,
      ok: false,
      error: `Candidate '${candidatePath}' returned non-JSON output for \`thread contract --json\` (not Zed Delta CLI)`,
    };
    binVerifyCache.set(cacheKey, verdict);
    return { ok: false, error: verdict.error };
  }

  const rec = parsed.value as Record<string, unknown>;
  const hasRange = typeof rec.min === "number" && Number.isFinite(rec.min) && typeof rec.max === "number" && Number.isFinite(rec.max);
  const hasOp = rec.operation === "contract";
  if (!hasRange && !hasOp) {
    const verdict: CachedBinVerdict = {
      expiresAt: now + DELTA_BIN_CACHE_TTL_MS,
      ok: false,
      error: `Candidate '${candidatePath}' returned unexpected contract JSON (not Zed Delta CLI)`,
    };
    binVerifyCache.set(cacheKey, verdict);
    return { ok: false, error: verdict.error };
  }

  const contract: DeltaContractInfo = {
    min: typeof rec.min === "number" ? rec.min : 0,
    max: typeof rec.max === "number" ? rec.max : 0,
    ...(typeof rec.operation === "string" ? { operation: rec.operation } : {}),
  };
  binVerifyCache.set(cacheKey, { expiresAt: now + DELTA_BIN_CACHE_TTL_MS, ok: true, contract });
  return { ok: true, contract };
}

export async function resolveDeltaBin(
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal } = {},
): Promise<DeltaBinResolution> {
  const env = opts.env ?? process.env;
  const { explicitOverride, candidates, rejectedError } = findDeltaBinCandidates(env, false, opts.cwd);
  if (rejectedError) {
    return {
      ok: false,
      reason: "invalid_delta_binary",
      error: rejectedError,
    };
  }
  if (candidates.length === 0) {
    return {
      ok: false,
      reason: "delta_not_installed",
      error: explicitOverride
        ? `DELTA_BIN '${env.DELTA_BIN}' does not exist or is not a regular file`
        : "Zed Delta CLI not found (checked DELTA_BIN, ~/Applications/Delta.app, /Applications/Delta.app, and PATH)",
    };
  }

  let lastError: string | undefined;
  for (const candidate of candidates) {
    const check = await verifyDeltaBinary(candidate, env, opts.signal);
    if (check.ok) {
      return { ok: true, binPath: candidate, contract: check.contract };
    }
    lastError = check.error;
    if (explicitOverride) break;
  }

  return {
    ok: false,
    reason: "invalid_delta_binary",
    error: lastError ?? "No verified Zed Delta CLI binary found",
  };
}

interface GitRepoFsInfo {
  isGitRepo: boolean;
  gitRoot?: string;
  hasRemote: boolean;
  hasDeltaDir: boolean;
}

/** Pure-filesystem Git root + remote + `.delta/` detector (0 subprocesses, <0.5ms). */
function inspectGitWorkspaceFs(cwd: string): GitRepoFsInfo {
  let cur = resolve(cwd || process.cwd());
  while (true) {
    const dotGit = join(cur, ".git");
    if (existsSync(dotGit)) {
      let gitDir: string | undefined;
      try {
        const st = statSync(dotGit);
        if (st.isDirectory()) {
          gitDir = dotGit;
        } else if (st.isFile()) {
          const content = readFileSync(dotGit, "utf8");
          const m = content.match(/^gitdir:\s*(.+?)\s*$/m);
          if (m && m[1]) {
            gitDir = isAbsolute(m[1]) ? resolve(m[1]) : resolve(cur, m[1]);
          }
        }
      } catch {
        gitDir = undefined;
      }

      let hasRemote = false;
      if (gitDir) {
        const configPaths: string[] = [join(gitDir, "config")];
        const commonDirFile = join(gitDir, "commondir");
        if (existsSync(commonDirFile)) {
          try {
            const relCommon = readFileSync(commonDirFile, "utf8").trim();
            if (relCommon) {
              const commonDir = isAbsolute(relCommon) ? resolve(relCommon) : resolve(gitDir, relCommon);
              configPaths.push(join(commonDir, "config"));
            }
          } catch {}
        }
        for (const cfgPath of configPaths) {
          if (!existsSync(cfgPath)) continue;
          try {
            const cfg = readFileSync(cfgPath, "utf8");
            // Check for any [remote "..."] section containing a url = ... entry
            const remoteSections = cfg.split(/^\s*\[/m).slice(1);
            for (const sec of remoteSections) {
              if (/^remote\s+"[^"]+"\]/i.test(sec) && /^\s*url\s*=\s*\S+/m.test(sec)) {
                hasRemote = true;
                break;
              }
            }
            if (hasRemote) break;
          } catch {}
        }
      }

      const deltaDir = join(cur, ".delta");
      let hasDeltaDir = false;
      try {
        hasDeltaDir = existsSync(deltaDir) && statSync(deltaDir).isDirectory();
      } catch {
        hasDeltaDir = false;
      }

      return { isGitRepo: true, gitRoot: cur, hasRemote, hasDeltaDir };
    }
    const parent = dirname(cur);
    if (parent === cur) {
      return { isGitRepo: false, hasRemote: false, hasDeltaDir: false };
    }
    cur = parent;
  }
}

export async function getDeltaStatus(
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; verifyBin?: boolean; signal?: AbortSignal } = {},
): Promise<DeltaStatusResult> {
  const env = opts.env ?? process.env;
  const resolvedCwd = resolve(opts.cwd || process.cwd());
  const threadId = String(env.DELTA_CURRENT_THREAD_ID ?? "").trim() || undefined;
  const cacheKey = `${resolvedCwd}\0${env.DELTA_BIN ?? ""}\0${threadId ?? ""}\0${env.PATH ?? ""}\0${opts.verifyBin ? "1" : "0"}`;
  const now = Date.now();
  const cached = statusCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }

  const storeResult = (result: DeltaStatusResult): DeltaStatusResult => {
    statusCache.set(cacheKey, { expiresAt: now + DELTA_STATUS_CACHE_TTL_MS, value: result });
    return result;
  };
  // Pure FS candidate check first (0 subprocesses; stops at first candidate on disk).
  const { explicitOverride, candidates, rejectedError } = findDeltaBinCandidates(env, true, resolvedCwd);
  if (rejectedError) {
    return storeResult({
      ok: true,
      installed: false,
      active: false,
      ...(threadId ? { threadId } : {}),
      reason: "invalid_delta_binary",
      error: rejectedError,
    });
  }
  if (candidates.length === 0) {
    return storeResult({
      ok: true,
      installed: false,
      active: false,
      ...(threadId ? { threadId } : {}),
      reason: "delta_not_installed",
    });
  }

  // Pure FS Git + remote + .delta/ check (0 subprocesses on non-Git / /tmp / non-Delta dirs).
  const gitInfo = inspectGitWorkspaceFs(resolvedCwd);
  const firstCandidate = candidates[0]!;

  const inspectCachedCandidateStatus = (): { knownInvalid: boolean; knownValid: boolean } => {
    const fi = isRegularFile(firstCandidate);
    const ck = `${firstCandidate}\0${fi.mtimeMs}`;
    const cv = binVerifyCache.get(ck);
    if (cv && cv.expiresAt > now) {
      return { knownInvalid: !cv.ok, knownValid: cv.ok };
    }
    return { knownInvalid: false, knownValid: isDeltaAppBundlePath(firstCandidate) };
  };

  const quickBinHint = inspectCachedCandidateStatus();

  if (!opts.verifyBin) {
    if (!gitInfo.isGitRepo) {
      return storeResult({
        ok: true,
        installed: !quickBinHint.knownInvalid && (!explicitOverride || quickBinHint.knownValid),
        active: false,
        ...(!quickBinHint.knownInvalid ? { binPath: firstCandidate } : {}),
        ...(threadId ? { threadId } : {}),
        reason: "not_git_repo",
      });
    }
    if (!gitInfo.hasRemote) {
      return storeResult({
        ok: true,
        installed: !quickBinHint.knownInvalid && (!explicitOverride || quickBinHint.knownValid),
        active: false,
        ...(!quickBinHint.knownInvalid ? { binPath: firstCandidate } : {}),
        gitRoot: gitInfo.gitRoot,
        ...(threadId ? { threadId } : {}),
        reason: "no_git_remote",
      });
    }
    if (!threadId && !gitInfo.hasDeltaDir) {
      return storeResult({
        ok: true,
        installed: !quickBinHint.knownInvalid && (!explicitOverride || quickBinHint.knownValid),
        active: false,
        ...(!quickBinHint.knownInvalid ? { binPath: firstCandidate } : {}),
        gitRoot: gitInfo.gitRoot,
        reason: "not_mounted",
      });
    }
  }

  // Workspace is Delta-eligible (or caller requested verifyBin): verify binary via `thread contract --json`.
  const binRes = await resolveDeltaBin({ cwd: resolvedCwd, env, signal: opts.signal });
  if (!binRes.ok || !binRes.binPath) {
    return storeResult({
      ok: true,
      installed: false,
      active: false,
      ...(gitInfo.gitRoot ? { gitRoot: gitInfo.gitRoot } : {}),
      ...(threadId ? { threadId } : {}),
      reason: binRes.reason ?? "invalid_delta_binary",
      ...(binRes.error ? { error: binRes.error } : {}),
    });
  }

  if (!gitInfo.isGitRepo) {
    return storeResult({
      ok: true,
      installed: true,
      active: false,
      binPath: binRes.binPath,
      ...(binRes.contract ? { contract: binRes.contract } : {}),
      ...(threadId ? { threadId } : {}),
      reason: "not_git_repo",
    });
  }
  if (!gitInfo.hasRemote) {
    return storeResult({
      ok: true,
      installed: true,
      active: false,
      binPath: binRes.binPath,
      gitRoot: gitInfo.gitRoot,
      ...(binRes.contract ? { contract: binRes.contract } : {}),
      ...(threadId ? { threadId } : {}),
      reason: "no_git_remote",
    });
  }
  if (!threadId && !gitInfo.hasDeltaDir) {
    return storeResult({
      ok: true,
      installed: true,
      active: false,
      binPath: binRes.binPath,
      gitRoot: gitInfo.gitRoot,
      ...(binRes.contract ? { contract: binRes.contract } : {}),
      reason: "not_mounted",
    });
  }

  return storeResult({
    ok: true,
    installed: true,
    active: true,
    binPath: binRes.binPath,
    gitRoot: gitInfo.gitRoot,
    ...(threadId ? { threadId } : {}),
    ...(binRes.contract ? { contract: binRes.contract } : {}),
  });
}

function validateSafeArg(value: string, label: string, maxLen = 512): { ok: true; value: string } | { ok: false; error: string } {
  const s = String(value ?? "").trim();
  if (!s) return { ok: false, error: `${label} must be a non-empty string` };
  if (s.includes("\0") || s.includes("\r") || s.includes("\n")) {
    return { ok: false, error: `Invalid ${label}: control characters are disallowed` };
  }
  if (s.startsWith("-")) {
    return { ok: false, error: `Invalid ${label}: leading '-' is disallowed` };
  }
  if (s.length > maxLen) {
    return { ok: false, error: `Invalid ${label}: exceeds ${maxLen} characters` };
  }
  return { ok: true, value: s };
}

function validateWorkspaceFilePath(
  filePath: string,
  cwd?: string,
): { ok: true; relPath: string; execCwd: string; absPath: string } | { ok: false; error: string } {
  const raw = String(filePath ?? "").trim();
  if (!raw || raw.includes("\0") || raw.includes("\r") || raw.includes("\n")) {
    return { ok: false, error: "Invalid file path" };
  }
  if (raw.startsWith("-")) {
    return { ok: false, error: `Refused file path starting with '-': ${raw}` };
  }
  const baseCwd = resolve(cwd || process.cwd());
  const gitInfo = inspectGitWorkspaceFs(baseCwd);
  const rootDir = resolveCanonicalPath(gitInfo.gitRoot ?? baseCwd);
  const absPath = isAbsolute(raw) ? resolve(raw) : resolve(baseCwd, raw);
  const canonicalTarget = resolveCanonicalPath(absPath);

  const rootPrefix = rootDir.endsWith(sep) ? rootDir : `${rootDir}${sep}`;
  if (canonicalTarget !== rootDir && !canonicalTarget.startsWith(rootPrefix)) {
    return { ok: false, error: `Refused path outside workspace root: ${raw}` };
  }
  const relPosix = relative(rootDir, canonicalTarget).split(sep).join("/");
  if (!relPosix || relPosix === "." || relPosix.startsWith("..")) {
    return { ok: false, error: `Refused invalid relative workspace path: ${raw}` };
  }
  if (relPosix.startsWith("-")) {
    return { ok: false, error: `Refused file path starting with '-': ${relPosix}` };
  }
  if (isSecretWorkspacePath(raw) || isSecretWorkspacePath(relPosix) || isSecretWorkspacePath(canonicalTarget)) {
    return { ok: false, error: `Refused secret workspace path: ${raw}` };
  }
  return { ok: true, relPath: relPosix, execCwd: rootDir, absPath: canonicalTarget };
}

function formatLineRange(
  lines: [number, number] | [number] | string | undefined,
): { ok: true; value?: string } | { ok: false; error: string } {
  if (lines === undefined || lines === null) return { ok: true, value: undefined };
  if (Array.isArray(lines)) {
    const start = Math.floor(Number(lines[0]));
    if (!Number.isFinite(start) || start < 1) {
      return { ok: false, error: `Invalid start line: ${String(lines[0])}` };
    }
    if (lines.length === 1 || lines[1] === undefined || lines[1] === null) {
      return { ok: true, value: `${start},${start}` };
    }
    const end = Math.floor(Number(lines[1]));
    if (!Number.isFinite(end) || end < start) {
      return { ok: false, error: `Invalid line range [${start}, ${String(lines[1])}] (end must be >= start)` };
    }
    return { ok: true, value: `${start},${end}` };
  }
  const s = String(lines).trim();
  if (!s) return { ok: true, value: undefined };
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    if (n < 1) return { ok: false, error: `Invalid line number: ${s}` };
    return { ok: true, value: `${n},${n}` };
  }
  if (!/^(?:\d+,\d+|\d+,\+\d+|\d+,-\d+|\d+,|,\d+)$/.test(s)) {
    return { ok: false, error: `Invalid line range '${s}' (expected [start, end] or START,END)` };
  }
  return { ok: true, value: s };
}

async function execDeltaJson(
  cliArgs: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; stdin?: string; signal?: AbortSignal } = {},
): Promise<DeltaCommandResult> {
  const env = opts.env ?? process.env;
  const binRes = await resolveDeltaBin({ cwd: opts.cwd, env, signal: opts.signal });
  if (!binRes.ok || !binRes.binPath) {
    return {
      ok: false,
      error: redactSecretsText(binRes.error ?? "Delta CLI unavailable"),
    };
  }
  const proc = await spawnDeltaProcess(binRes.binPath, cliArgs, {
    cwd: opts.cwd ? resolve(opts.cwd) : process.cwd(),
    env,
    timeoutMs: opts.timeoutMs,
    stdin: opts.stdin,
    signal: opts.signal,
  });

  const cleanOut = redactSecretsText(proc.stdout.trim());
  const cleanErr = redactSecretsText(proc.stderr.trim());

  if (proc.spawnError || proc.timedOut) {
    return {
      ok: false,
      output: cleanOut || undefined,
      stderr: cleanErr || undefined,
      exitCode: proc.exitCode,
      error: redactSecretsText(proc.spawnError || cleanErr || "delta command failed"),
    };
  }

  const parsed = tryParseJson(proc.stdout);
  if (proc.exitCode !== 0) {
    const errPayload = parsed.ok ? redactSecretsValue(parsed.value) : undefined;
    const errMsg =
      (errPayload && typeof errPayload === "object" && typeof (errPayload as Record<string, unknown>).error === "string"
        ? String((errPayload as Record<string, unknown>).error)
        : undefined)
      || cleanErr
      || cleanOut
      || `delta exited with code ${proc.exitCode}`;
    return {
      ok: false,
      ...(errPayload !== undefined ? { data: errPayload } : {}),
      ...(cleanOut ? { output: cleanOut } : {}),
      ...(cleanErr ? { stderr: cleanErr } : {}),
      exitCode: proc.exitCode,
      error: redactSecretsText(errMsg),
    };
  }

  if (parsed.ok) {
    return {
      ok: true,
      data: redactSecretsValue(parsed.value),
      ...(cleanErr ? { stderr: cleanErr } : {}),
      exitCode: proc.exitCode,
    };
  }

  return {
    ok: true,
    output: cleanOut,
    ...(cleanErr ? { stderr: cleanErr } : {}),
    exitCode: proc.exitCode,
  };
}

export function classifyBlameLineOrigin(line: {
  commits?: Array<{ commit?: string | null }>;
  edits?: Array<{ kind?: string }>;
}): DeltaOriginClass {
  const edits = Array.isArray(line.edits) ? line.edits : [];
  if (edits.length > 0) {
    if (edits.some((e) => e && e.kind === "user")) return "human_edit";
    if (edits.some((e) => e && typeof e.kind === "string" && DELTA_AGENT_EDIT_KINDS.has(e.kind))) return "agent_edit";
    return "agent_edit";
  }
  const commits = Array.isArray(line.commits) ? line.commits : [];
  if (commits.some((c) => c && typeof c.commit === "string" && c.commit.trim().length > 0)) {
    return "git_only";
  }
  return "uncommitted";
}

function primaryEditForLine(line: DeltaBlameLine): DeltaBlameEdit | undefined {
  if (!Array.isArray(line.edits) || line.edits.length === 0) return undefined;
  const userEdit = line.edits.find((e) => e.kind === "user");
  if (userEdit) return userEdit;
  return line.edits[0];
}

function primaryCommitForLine(line: DeltaBlameLine): string | null {
  if (!Array.isArray(line.commits) || line.commits.length === 0) return null;
  const committed = line.commits.find((c) => typeof c.commit === "string" && c.commit.trim().length > 0);
  return committed?.commit ?? null;
}

function buildBlameSpansAndThreads(lines: DeltaBlameLine[]): {
  spans: DeltaBlameSpan[];
  threads: DeltaBlameThreadRef[];
  summary: Record<DeltaOriginClass, number>;
} {
  const spans: DeltaBlameSpan[] = [];
  const summary: Record<DeltaOriginClass, number> = {
    human_edit: 0,
    agent_edit: 0,
    git_only: 0,
    uncommitted: 0,
  };
  const threadMap = new Map<
    string,
    { threadId: string; threadName?: string; kinds: Set<string>; usernames: Set<string>; lineCount: number }
  >();

  let curKey = "";
  let curSpan: DeltaBlameSpan | null = null;

  for (const line of lines) {
    summary[line.originClass]++;
    for (const edit of line.edits) {
      if (typeof edit.thread_id === "string" && edit.thread_id.trim()) {
        const tid = edit.thread_id.trim();
        let entry = threadMap.get(tid);
        if (!entry) {
          entry = { threadId: tid, threadName: edit.thread_name, kinds: new Set(), usernames: new Set(), lineCount: 0 };
          threadMap.set(tid, entry);
        }
        if (!entry.threadName && edit.thread_name) entry.threadName = edit.thread_name;
        if (edit.kind) entry.kinds.add(edit.kind);
        if (edit.username) entry.usernames.add(edit.username);
        entry.lineCount++;
      }
    }

    const edit = primaryEditForLine(line);
    const commit = primaryCommitForLine(line);
    const key = [
      line.originClass,
      edit?.kind ?? "",
      edit?.thread_id ?? "",
      edit?.username ?? "",
      commit ?? "",
    ].join("\0");

    if (curSpan && key === curKey && line.line === curSpan.endLine + 1) {
      curSpan.endLine = line.line;
      curSpan.lineCount++;
      if (typeof edit?.written_at_ms === "number" && (curSpan.writtenAtMs === undefined || edit.written_at_ms > curSpan.writtenAtMs)) {
        curSpan.writtenAtMs = edit.written_at_ms;
      }
    } else {
      curSpan = {
        startLine: line.line,
        endLine: line.line,
        lineCount: 1,
        originClass: line.originClass,
        ...(edit?.kind ? { kind: edit.kind } : {}),
        ...(edit?.thread_id ? { threadId: edit.thread_id } : {}),
        ...(edit?.thread_name ? { threadName: edit.thread_name } : {}),
        ...(edit?.username ? { username: edit.username } : {}),
        ...(typeof edit?.written_at_ms === "number" ? { writtenAtMs: edit.written_at_ms } : {}),
        ...(edit?.tool_call_id ? { toolCallId: edit.tool_call_id } : {}),
        ...(commit !== null ? { commit } : {}),
      };
      spans.push(curSpan);
      curKey = key;
    }
  }

  const threads: DeltaBlameThreadRef[] = Array.from(threadMap.values()).map((t) => ({
    threadId: t.threadId,
    ...(t.threadName ? { threadName: t.threadName } : {}),
    kinds: Array.from(t.kinds),
    usernames: Array.from(t.usernames),
    lineCount: t.lineCount,
  }));

  return { spans, threads, summary };
}

export async function runDeltaBlame(
  filePath: string,
  opts: { lines?: [number, number] | [number] | string; revision?: string; cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
  signal?: AbortSignal,
): Promise<DeltaBlameResult> {
  const emptySummary: Record<DeltaOriginClass, number> = { human_edit: 0, agent_edit: 0, git_only: 0, uncommitted: 0 };
  const pathCheck = validateWorkspaceFilePath(filePath, opts.cwd);
  if (!pathCheck.ok) {
    return { ok: false, lines: [], spans: [], threads: [], summary: emptySummary, error: pathCheck.error };
  }
  const rangeCheck = formatLineRange(opts.lines);
  if (!rangeCheck.ok) {
    return { ok: false, lines: [], spans: [], threads: [], summary: emptySummary, error: rangeCheck.error };
  }

  const args = ["--json", "blame", "--json=v2"];
  if (opts.revision !== undefined && String(opts.revision).trim() !== "") {
    const revCheck = validateSafeArg(opts.revision, "revision", 256);
    if (!revCheck.ok) {
      return { ok: false, lines: [], spans: [], threads: [], summary: emptySummary, error: revCheck.error };
    }
    args.push("--revision", revCheck.value);
  }
  if (rangeCheck.value) {
    args.push("-L", rangeCheck.value);
  }
  args.push("--", pathCheck.relPath);

  const res = await execDeltaJson(args, {
    cwd: pathCheck.execCwd,
    env: opts.env,
    timeoutMs: opts.timeoutMs,
    signal,
  });
  if (!res.ok) {
    return { ok: false, path: pathCheck.relPath, lines: [], spans: [], threads: [], summary: emptySummary, error: res.error };
  }

  const raw = res.data && typeof res.data === "object" && !Array.isArray(res.data)
    ? (res.data as Record<string, unknown>)
    : {};
  const rawLines = Array.isArray(raw.lines) ? raw.lines : [];
  const lines: DeltaBlameLine[] = rawLines.map((entry, idx) => {
    const rec = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
    const commits: DeltaBlameCommit[] = Array.isArray(rec.commits)
      ? rec.commits.map((c) => {
        const cr = c && typeof c === "object" ? (c as Record<string, unknown>) : {};
        return {
          commit: typeof cr.commit === "string" ? cr.commit : null,
          ...(Array.isArray(cr.byte_ranges) ? { byte_ranges: cr.byte_ranges as Array<[number, number]> } : {}),
        };
      })
      : [];
    const edits: DeltaBlameEdit[] = Array.isArray(rec.edits)
      ? rec.edits.map((e) => {
        const er = e && typeof e === "object" ? (e as Record<string, unknown>) : {};
        return {
          kind: String(er.kind ?? "unknown"),
          ...(typeof er.thread_id === "string" ? { thread_id: er.thread_id } : {}),
          ...(typeof er.thread_name === "string" ? { thread_name: er.thread_name } : {}),
          ...(typeof er.username === "string" ? { username: er.username } : {}),
          ...(typeof er.written_at_ms === "number" ? { written_at_ms: er.written_at_ms } : {}),
          ...(typeof er.tool_call_id === "string" ? { tool_call_id: er.tool_call_id } : {}),
          ...(typeof er.open_url === "string" ? { open_url: er.open_url } : {}),
          ...(Array.isArray(er.byte_ranges) ? { byte_ranges: er.byte_ranges as Array<[number, number]> } : {}),
        };
      })
      : [];
    const lineNum = typeof rec.line === "number" ? rec.line : idx + 1;
    const content = typeof rec.content === "string" ? rec.content : "";
    const originClass = classifyBlameLineOrigin({ commits, edits });
    return { line: lineNum, content, commits, edits, originClass };
  });

  const { spans, threads, summary } = buildBlameSpansAndThreads(lines);
  return redactSecretsValue({
    ok: true,
    path: typeof raw.path === "string" ? raw.path : pathCheck.relPath,
    revision: typeof raw.revision === "string" || raw.revision === null ? (raw.revision as string | null) : null,
    ...(typeof raw.schema_version === "number" ? { schemaVersion: raw.schema_version } : {}),
    lines,
    spans,
    threads,
    summary,
  });
}

function normalizeNoteEntry(raw: unknown, fallbackKind: string): DeltaNoteItem {
  const rec = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const id = typeof rec.id === "string"
    ? rec.id
    : (typeof rec.note_id === "string" ? rec.note_id : undefined);
  const kind = typeof rec.kind === "string" && rec.kind.trim() ? rec.kind.trim() : fallbackKind;
  const text = typeof rec.text === "string"
    ? rec.text
    : (typeof rec.content === "string"
      ? rec.content
      : (typeof rec.payload === "string"
        ? rec.payload
        : (typeof rec.body === "string" ? rec.body : undefined)));
  const author = typeof rec.author === "string"
    ? rec.author
    : (typeof rec.username === "string" ? rec.username : undefined);
  const threadId = typeof rec.thread_id === "string"
    ? rec.thread_id
    : (typeof rec.threadId === "string" ? rec.threadId : undefined);
  let lines: [number, number] | undefined;
  if (Array.isArray(rec.lines) && rec.lines.length >= 2 && typeof rec.lines[0] === "number" && typeof rec.lines[1] === "number") {
    lines = [rec.lines[0], rec.lines[1]];
  } else if (typeof rec.start_line === "number" && typeof rec.end_line === "number") {
    lines = [rec.start_line, rec.end_line];
  } else if (Array.isArray(rec.ranges) && rec.ranges.length > 0) {
    const r0 = rec.ranges[0];
    if (r0 && typeof r0 === "object") {
      const rr = r0 as Record<string, unknown>;
      const s = typeof rr.start_line === "number" ? rr.start_line : (typeof rr.start === "number" ? rr.start : undefined);
      const e = typeof rr.end_line === "number" ? rr.end_line : (typeof rr.end === "number" ? rr.end : s);
      if (s !== undefined && e !== undefined) lines = [s, e];
    }
  }
  return {
    ...(id ? { id } : {}),
    kind,
    ...(text !== undefined ? { text } : {}),
    ...(author ? { author } : {}),
    ...(typeof rec.username === "string" ? { username: rec.username } : {}),
    ...(threadId ? { threadId } : {}),
    ...(lines ? { lines } : {}),
    raw: rec,
  };
}

function extractNoteArray(data: unknown): unknown[] {
  if (Array.isArray(data)) return data;
  if (data && typeof data === "object") {
    const rec = data as Record<string, unknown>;
    if (Array.isArray(rec.notes)) return rec.notes;
    if (Array.isArray(rec.items)) return rec.items;
    if (Array.isArray(rec.entries)) return rec.entries;
  }
  return [];
}

function extractKindsArray(data: unknown): string[] {
  const arr = Array.isArray(data)
    ? data
    : (data && typeof data === "object" && Array.isArray((data as Record<string, unknown>).kinds)
      ? ((data as Record<string, unknown>).kinds as unknown[])
      : []);
  const out: string[] = [];
  for (const item of arr) {
    const name = typeof item === "string"
      ? item.trim()
      : (item && typeof item === "object" && typeof (item as Record<string, unknown>).kind === "string"
        ? String((item as Record<string, unknown>).kind).trim()
        : (item && typeof item === "object" && typeof (item as Record<string, unknown>).name === "string"
          ? String((item as Record<string, unknown>).name).trim()
          : ""));
    if (name && /^[A-Za-z0-9._-]{1,64}$/.test(name) && !out.includes(name)) {
      out.push(name);
    }
  }
  return out;
}

export async function runDeltaNotes(
  filePath: string,
  opts: {
    lines?: [number, number] | [number] | string;
    kinds?: string[];
    revision?: string;
    show?: boolean;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
  } = {},
  signal?: AbortSignal,
): Promise<DeltaNotesResult> {
  const pathCheck = validateWorkspaceFilePath(filePath, opts.cwd);
  if (!pathCheck.ok) {
    return { ok: false, kindsQueried: [], notes: [], error: pathCheck.error };
  }
  const rangeCheck = formatLineRange(opts.lines);
  if (!rangeCheck.ok) {
    return { ok: false, path: pathCheck.relPath, kindsQueried: [], notes: [], error: rangeCheck.error };
  }

  let revisionArg: string | undefined;
  if (opts.revision !== undefined && String(opts.revision).trim() !== "") {
    const revCheck = validateSafeArg(opts.revision, "revision", 256);
    if (!revCheck.ok) {
      return { ok: false, path: pathCheck.relPath, kindsQueried: [], notes: [], error: revCheck.error };
    }
    revisionArg = revCheck.value;
  }

  // Verify binary once up-front before fanning out per kind.
  const binRes = await resolveDeltaBin({ cwd: pathCheck.execCwd, env: opts.env, signal });
  if (!binRes.ok) {
    return { ok: false, path: pathCheck.relPath, kindsQueried: [], notes: [], error: binRes.error };
  }

  let kinds: string[] = [];
  if (Array.isArray(opts.kinds) && opts.kinds.length > 0) {
    for (const rawKind of opts.kinds) {
      const k = String(rawKind ?? "").trim();
      if (!/^[A-Za-z0-9._-]{1,64}$/.test(k)) {
        return { ok: false, path: pathCheck.relPath, kindsQueried: [], notes: [], error: `Invalid note kind '${rawKind}'` };
      }
      if (!kinds.includes(k)) kinds.push(k);
    }
  } else {
    const kindsRes = await execDeltaJson(["--json", "note", "kinds"], {
      cwd: pathCheck.execCwd,
      env: opts.env,
      timeoutMs: opts.timeoutMs,
      signal,
    });
    const discovered = kindsRes.ok ? extractKindsArray(kindsRes.data) : [];
    kinds = discovered.length > 0 ? discovered : [...DELTA_DEFAULT_NOTE_KINDS];
  }

  const warnings: string[] = [];
  const listResults = await Promise.all(
    kinds.map(async (kind) => {
      const args = ["--json", "note", "list", "--kind", kind];
      if (revisionArg) args.push("--revision", revisionArg);
      if (rangeCheck.value) args.push("-L", rangeCheck.value);
      args.push("--", pathCheck.relPath);
      const res = await execDeltaJson(args, {
        cwd: pathCheck.execCwd,
        env: opts.env,
        timeoutMs: opts.timeoutMs,
        signal,
      });
      return { kind, res };
    }),
  );

  const notes: DeltaNoteItem[] = [];
  const seenIds = new Set<string>();
  let anySucceeded = false;
  for (const { kind, res } of listResults) {
    if (!res.ok) {
      warnings.push(`note list --kind ${kind}: ${res.error ?? "failed"}`);
      continue;
    }
    anySucceeded = true;
    for (const item of extractNoteArray(res.data)) {
      const normalized = normalizeNoteEntry(item, kind);
      if (normalized.id) {
        if (seenIds.has(normalized.id)) continue;
        seenIds.add(normalized.id);
      }
      notes.push(normalized);
    }
  }

  if (!anySucceeded && warnings.length > 0) {
    return redactSecretsValue({
      ok: false,
      path: pathCheck.relPath,
      kindsQueried: kinds,
      notes: [],
      warnings,
      error: warnings[0],
    });
  }

  // Hydrate full note text via `delta --json note show <id>` when missing (or show: true).
  const shouldHydrate = opts.show !== false;
  if (shouldHydrate && notes.length > 0) {
    const toHydrate = notes
      .filter((n) => n.id && (opts.show === true || n.text === undefined))
      .slice(0, DELTA_MAX_SHOW_NOTES);
    const concurrency = 6;
    let idx = 0;
    await Promise.all(
      Array.from({ length: Math.min(concurrency, toHydrate.length) }, async () => {
        while (idx < toHydrate.length) {
          const note = toHydrate[idx++]!;
          const idCheck = validateSafeArg(note.id!, "note id", 128);
          if (!idCheck.ok) continue;
          const showRes = await execDeltaJson(["--json", "note", "show", "--", idCheck.value], {
            cwd: pathCheck.execCwd,
            env: opts.env,
            timeoutMs: opts.timeoutMs,
            signal,
          });
          if (showRes.ok && showRes.data && typeof showRes.data === "object") {
            const hydrated = normalizeNoteEntry(showRes.data, note.kind);
            if (hydrated.text !== undefined) note.text = hydrated.text;
            if (!note.author && hydrated.author) note.author = hydrated.author;
            if (!note.username && hydrated.username) note.username = hydrated.username;
            if (!note.threadId && hydrated.threadId) note.threadId = hydrated.threadId;
            if (!note.lines && hydrated.lines) note.lines = hydrated.lines;
            note.raw = hydrated.raw;
          } else if (!showRes.ok) {
            warnings.push(`note show ${note.id}: ${showRes.error ?? "failed"}`);
          }
        }
      }),
    );
  }

  return redactSecretsValue({
    ok: true,
    path: pathCheck.relPath,
    kindsQueried: kinds,
    notes,
    ...(warnings.length > 0 ? { warnings } : {}),
  });
}

export async function runDeltaNoteAdd(
  filePath: string,
  opts: {
    lines: [number, number] | [number] | string;
    kind: string;
    text: string;
    revision?: string;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
  },
  signal?: AbortSignal,
): Promise<DeltaCommandResult> {
  const pathCheck = validateWorkspaceFilePath(filePath, opts.cwd);
  if (!pathCheck.ok) return { ok: false, error: pathCheck.error };

  const rangeCheck = formatLineRange(opts.lines);
  if (!rangeCheck.ok || !rangeCheck.value) {
    return { ok: false, error: rangeCheck.ok ? "delta.noteAdd requires lines: [start, end]" : rangeCheck.error };
  }

  const kind = String(opts.kind ?? "").trim();
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(kind)) {
    return { ok: false, error: `Invalid note kind '${opts.kind}'` };
  }

  const rawText = String(opts.text ?? "").trim();
  if (!rawText) {
    return { ok: false, error: "delta.noteAdd requires non-empty text" };
  }
  const safeText = redactSecretsText(rawText);

  const args = ["--json", "note", "add", "--kind", kind, "-L", rangeCheck.value];
  if (opts.revision !== undefined && String(opts.revision).trim() !== "") {
    const revCheck = validateSafeArg(opts.revision, "revision", 256);
    if (!revCheck.ok) return { ok: false, error: revCheck.error };
    args.push("--revision", revCheck.value);
  }
  args.push("--text", safeText, "--", pathCheck.relPath);

  return execDeltaJson(args, {
    cwd: pathCheck.execCwd,
    env: opts.env,
    timeoutMs: opts.timeoutMs,
    signal,
  });
}

export function buildAuthorityTriage(
  blame: DeltaBlameResult | undefined,
  notes: DeltaNotesResult | undefined,
): {
  highestAuthority: DeltaWhyResult["highestAuthority"];
  triage: DeltaTriageEntry[];
  summary: string;
} {
  const triage: DeltaTriageEntry[] = [];
  let hasDecisionNote = false;
  let hasHumanEdit = false;
  let hasUncommitted = false;
  let hasAgentEdit = false;
  let hasGitOnly = false;

  for (const note of notes?.notes ?? []) {
    const k = note.kind.toLowerCase();
    if (k === "decision" || k === "rationale") {
      hasDecisionNote = true;
      triage.push({
        tag: AUTHORITY_TAGS.DECISION_NOTE,
        epistemicClass: "human_decision",
        posture: "Preserve & Respect. Surface verbatim note before refactoring; require explicit human ruling to overturn.",
        source: "note",
        kind: note.kind,
        ...(note.id ? { noteId: note.id } : {}),
        ...(note.lines ? { lines: note.lines } : {}),
        ...(note.author ? { username: note.author } : {}),
        ...(note.threadId ? { threadId: note.threadId } : {}),
        ...(note.text !== undefined ? { text: note.text } : {}),
      });
    } else {
      triage.push({
        tag: AUTHORITY_TAGS.OTHER_NOTE,
        epistemicClass: "note",
        posture: "Inspect note context and verify current applicability in bytes.",
        source: "note",
        kind: note.kind,
        ...(note.id ? { noteId: note.id } : {}),
        ...(note.lines ? { lines: note.lines } : {}),
        ...(note.author ? { username: note.author } : {}),
        ...(note.threadId ? { threadId: note.threadId } : {}),
        ...(note.text !== undefined ? { text: note.text } : {}),
      });
    }
  }

  for (const span of blame?.spans ?? []) {
    const lines: [number, number] = [span.startLine, span.endLine];
    if (span.originClass === "human_edit") {
      hasHumanEdit = true;
      triage.push({
        tag: AUTHORITY_TAGS.HUMAN_EDIT,
        epistemicClass: "active_human_intent",
        posture: "High Friction / Ask First. Do not silently overwrite hand-edited bytes without checking comments or asking.",
        source: "blame_span",
        lines,
        ...(span.kind ? { kind: span.kind } : {}),
        ...(span.threadId ? { threadId: span.threadId } : {}),
        ...(span.threadName ? { threadName: span.threadName } : {}),
        ...(span.username ? { username: span.username } : {}),
        ...(span.commit !== undefined ? { commit: span.commit } : {}),
      });
    } else if (span.originClass === "agent_edit") {
      hasAgentEdit = true;
      triage.push({
        tag: AUTHORITY_TAGS.PRIOR_AGENT,
        epistemicClass: "prior_agent_hypothesis",
        posture: "Zero Deference — Verify & Consolidate Boldly! Treat prior thread purely as a failure-mode clue; verify in real bytes/tests and refactor or delete if premise is obsolete.",
        source: "blame_span",
        lines,
        ...(span.kind ? { kind: span.kind } : {}),
        ...(span.threadId ? { threadId: span.threadId } : {}),
        ...(span.threadName ? { threadName: span.threadName } : {}),
        ...(span.username ? { username: span.username } : {}),
        ...(span.commit !== undefined ? { commit: span.commit } : {}),
      });
    } else if (span.originClass === "uncommitted") {
      hasUncommitted = true;
      triage.push({
        tag: AUTHORITY_TAGS.UNATTRIBUTED_LOCAL,
        epistemicClass: "unattributed_local_edit",
        posture: "Potential unsaved local human work; inspect git diff before overwriting.",
        source: "blame_span",
        lines,
      });
    } else {
      hasGitOnly = true;
      triage.push({
        tag: AUTHORITY_TAGS.GIT_ONLY,
        epistemicClass: "git_only",
        posture: "Historical git commit without Delta thread metadata; verify behavior in bytes/tests.",
        source: "blame_span",
        lines,
        ...(span.commit !== undefined ? { commit: span.commit } : {}),
      });
    }
  }

  const highestAuthority: DeltaWhyResult["highestAuthority"] = hasDecisionNote
    ? "decision_note"
    : hasHumanEdit
      ? "human_edit"
      : hasUncommitted
        ? "uncommitted"
        : hasAgentEdit
          ? "agent_edit"
          : hasGitOnly
            ? "git_only"
            : "none";

  const summaryLines = triage.map((item) => {
    const loc = item.lines ? `L${item.lines[0]}-${item.lines[1]}` : "";
    const who = item.username ? ` @${item.username}` : "";
    const tid = item.threadId ? ` thread=${item.threadId}` : "";
    const body = item.text ? `: ${JSON.stringify(item.text.slice(0, 140))}` : "";
    const kindPart = item.kind ? ` (${item.kind})` : "";
    return `${item.tag}${loc ? " " + loc : ""}${kindPart}${who}${tid}${body}`;
  });

  return {
    highestAuthority,
    triage,
    summary: summaryLines.join("\n") || "No Delta provenance signals found for this range.",
  };
}

export async function runDeltaWhy(
  filePath: string,
  opts: {
    lines?: [number, number] | [number] | string;
    question?: string;
    model?: string;
    kinds?: string[];
    revision?: string;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
  } = {},
  signal?: AbortSignal,
): Promise<DeltaWhyResult> {
  const pathCheck = validateWorkspaceFilePath(filePath, opts.cwd);
  if (!pathCheck.ok) {
    return {
      ok: false,
      highestAuthority: "none",
      triage: [],
      summary: "",
      threadIds: [],
      error: pathCheck.error,
    };
  }
  const rangeCheck = formatLineRange(opts.lines);
  if (!rangeCheck.ok) {
    return {
      ok: false,
      path: pathCheck.relPath,
      highestAuthority: "none",
      triage: [],
      summary: "",
      threadIds: [],
      error: rangeCheck.error,
    };
  }

  const [blame, notes] = await Promise.all([
    runDeltaBlame(filePath, {
      lines: opts.lines,
      revision: opts.revision,
      cwd: opts.cwd,
      env: opts.env,
      timeoutMs: opts.timeoutMs,
    }, signal),
    runDeltaNotes(filePath, {
      lines: opts.lines,
      kinds: opts.kinds,
      revision: opts.revision,
      cwd: opts.cwd,
      env: opts.env,
      timeoutMs: opts.timeoutMs,
    }, signal),
  ]);

  if (!blame.ok && !notes.ok) {
    return redactSecretsValue({
      ok: false,
      path: pathCheck.relPath,
      lines: rangeCheck.value,
      highestAuthority: "none",
      triage: [],
      summary: "",
      threadIds: [],
      blame,
      notes,
      error: blame.error || notes.error || "delta.why failed",
    });
  }

  const { highestAuthority, triage, summary } = buildAuthorityTriage(blame, notes);

  const threadIdSet = new Set<string>();
  for (const t of blame.threads) {
    if (t.threadId) threadIdSet.add(t.threadId);
  }
  for (const n of notes.notes) {
    if (n.threadId) threadIdSet.add(n.threadId);
  }
  const threadIds = Array.from(threadIdSet);

  let answer: DeltaWhyAnswer | undefined;
  const question = typeof opts.question === "string" ? opts.question.trim() : "";
  if (question) {
    const framedQuestion = `${ANTI_ECHO_CHAMBER_PREAMBLE}\n\nQuestion: ${redactSecretsText(question)}`;
    const askArgs = ["--json", "thread", "ask"];
    const targetThreads = threadIds.slice(0, DELTA_MAX_WHY_THREADS);
    if (targetThreads.length > 0) {
      for (const tid of targetThreads) {
        const tidCheck = validateSafeArg(tid, "threadId", 256);
        if (tidCheck.ok) askArgs.push("--thread", tidCheck.value);
      }
    } else {
      askArgs.push("--local", "--from", `wrote:${pathCheck.relPath}`);
    }
    if (opts.model !== undefined && String(opts.model).trim() !== "") {
      const modelCheck = validateSafeArg(opts.model, "model", 128);
      if (modelCheck.ok) {
        const normModel = modelCheck.value.startsWith("opencode-go/") && !modelCheck.value.startsWith("opencode-go/go/")
          ? `opencode-go/go/${modelCheck.value.slice("opencode-go/".length)}`
          : modelCheck.value;
        askArgs.push("--model", normModel);
      }
    }
    askArgs.push("--", framedQuestion);

    const askRes = await execDeltaJson(askArgs, {
      cwd: pathCheck.execCwd,
      env: opts.env,
      timeoutMs: opts.timeoutMs,
      signal,
    });

    if (askRes.ok) {
      answer = {
        source: "thread_ask",
        question: redactSecretsText(question),
        framedQuestion,
        data: askRes.data ?? askRes.output,
      };
    } else if (targetThreads.length > 0) {
      const fallbackRes = await runDeltaShow(targetThreads, {
        format: "summarize",
        cwd: pathCheck.execCwd,
        env: opts.env,
        timeoutMs: opts.timeoutMs,
      }, signal);
      answer = fallbackRes.ok
        ? {
          source: "thread_show_summarize_fallback",
          question: redactSecretsText(question),
          framedQuestion,
          askError: askRes.error,
          summaries: fallbackRes.data ?? fallbackRes.output,
        }
        : {
          source: "unavailable",
          question: redactSecretsText(question),
          framedQuestion,
          askError: askRes.error,
        };
    } else {
      answer = {
        source: "unavailable",
        question: redactSecretsText(question),
        framedQuestion,
        askError: askRes.error,
      };
    }
  }

  return redactSecretsValue({
    ok: true,
    path: pathCheck.relPath,
    ...(rangeCheck.value ? { lines: rangeCheck.value } : {}),
    highestAuthority,
    triage,
    summary,
    threadIds,
    blame,
    notes,
    ...(answer ? { answer } : {}),
  });
}

export async function runDeltaSearch(
  query: string,
  opts: {
    local?: boolean;
    limit?: number | "all";
    subagents?: boolean;
    similarTo?: string;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
  } = {},
  signal?: AbortSignal,
): Promise<DeltaCommandResult> {
  const args = ["--json", "thread", "search"];
  if (opts.local) args.push("--local");
  if (opts.subagents) args.push("--subagents");
  if (opts.similarTo !== undefined && String(opts.similarTo).trim() !== "") {
    const simCheck = validateSafeArg(opts.similarTo, "similarTo", 256);
    if (!simCheck.ok) return { ok: false, error: simCheck.error };
    args.push("--similar-to", simCheck.value);
  }
  if (opts.limit !== undefined) {
    if (opts.limit === "all") {
      args.push("-n", "all");
    } else {
      const n = Math.floor(Number(opts.limit));
      if (!Number.isFinite(n) || n < 1 || n > 1000) {
        return { ok: false, error: `Invalid search limit: ${String(opts.limit)}` };
      }
      args.push("-n", String(n));
    }
  }
  const q = String(query ?? "").trim();
  if (q) {
    if (q.includes("\0")) return { ok: false, error: "Invalid search query: NUL byte disallowed" };
    args.push("--", q);
  }
  return execDeltaJson(args, {
    cwd: opts.cwd,
    env: opts.env,
    timeoutMs: opts.timeoutMs,
    signal,
  });
}

const ALLOWED_SHOW_FORMATS = new Set(["full", "summarize", "messages", "highlights", "comments"]);

export async function runDeltaShow(
  thread: string | string[],
  opts: {
    format?: "full" | "summarize" | "messages" | "highlights" | "comments";
    messages?: string;
    current?: boolean;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
  } = {},
  signal?: AbortSignal,
): Promise<DeltaCommandResult> {
  const args = ["--json", "thread", "show"];
  if (opts.format !== undefined) {
    const fmt = String(opts.format).trim();
    if (!ALLOWED_SHOW_FORMATS.has(fmt)) {
      return { ok: false, error: `Invalid show format '${opts.format}' (expected full|summarize|messages|highlights|comments)` };
    }
    args.push("--format", fmt);
  }
  if (opts.messages !== undefined && String(opts.messages).trim() !== "") {
    const msgRange = String(opts.messages).trim();
    if (!/^\d+-\d+$/.test(msgRange)) {
      return { ok: false, error: `Invalid messages range '${msgRange}' (expected FIRST-LAST)` };
    }
    args.push("--messages", msgRange);
  }
  if (opts.current) {
    args.push("--current");
  }

  const rawThreads = Array.isArray(thread) ? thread : (thread !== undefined && thread !== null && String(thread).trim() ? [String(thread)] : []);
  const validThreads: string[] = [];
  for (const t of rawThreads) {
    const check = validateSafeArg(t, "thread", 512);
    if (!check.ok) return { ok: false, error: check.error };
    validThreads.push(check.value);
  }
  if (validThreads.length === 0 && !opts.current) {
    return { ok: false, error: "delta.show requires a thread id/URL (or { current: true })" };
  }
  if (validThreads.length > 0) {
    args.push("--", ...validThreads);
  }

  return execDeltaJson(args, {
    cwd: opts.cwd,
    env: opts.env,
    timeoutMs: opts.timeoutMs,
    signal,
  });
}

export async function runDeltaTree(
  thread?: string,
  opts: { cursor?: number; cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
  signal?: AbortSignal,
): Promise<DeltaCommandResult> {
  const args = ["--json", "thread", "tree"];
  if (opts.cursor !== undefined) {
    const c = Math.floor(Number(opts.cursor));
    if (!Number.isFinite(c) || c < 0) {
      return { ok: false, error: `Invalid cursor: ${String(opts.cursor)}` };
    }
    args.push("--cursor", String(c));
  }
  if (thread !== undefined && String(thread).trim() !== "") {
    const check = validateSafeArg(thread, "thread", 512);
    if (!check.ok) return { ok: false, error: check.error };
    args.push("--", check.value);
  }
  return execDeltaJson(args, {
    cwd: opts.cwd,
    env: opts.env,
    timeoutMs: opts.timeoutMs,
    signal,
  });
}

export async function runDeltaSend(
  thread: string,
  message: string,
  opts: { from?: string; cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
  signal?: AbortSignal,
): Promise<DeltaCommandResult> {
  const threadCheck = validateSafeArg(thread, "thread", 512);
  if (!threadCheck.ok) return { ok: false, error: threadCheck.error };
  const rawMsg = String(message ?? "").trim();
  if (!rawMsg) return { ok: false, error: "delta.send requires a non-empty message" };
  if (rawMsg.includes("\0")) return { ok: false, error: "delta.send message contains NUL byte" };

  const args = ["--json", "thread", "send"];
  if (opts.from !== undefined && String(opts.from).trim() !== "") {
    const fromCheck = validateSafeArg(opts.from, "from", 512);
    if (!fromCheck.ok) return { ok: false, error: fromCheck.error };
    args.push("--from", fromCheck.value);
  }
  const safeMsg = redactSecretsText(rawMsg);
  args.push("--", threadCheck.value, safeMsg);

  return execDeltaJson(args, {
    cwd: opts.cwd,
    env: opts.env,
    timeoutMs: opts.timeoutMs,
    signal,
  });
}

export async function runDeltaFork(
  opts: {
    thread?: string;
    name?: string;
    subthread?: boolean;
    sharedWorktrees?: boolean;
    atVersion?: string;
    fromVersion?: string;
    atAnchor?: string;
    revertToAnchor?: boolean;
    revertNotice?: "record" | "omit";
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
  } = {},
  signal?: AbortSignal,
): Promise<DeltaCommandResult> {
  const env = opts.env ?? process.env;
  const targetThread = String(opts.thread ?? env.DELTA_CURRENT_THREAD_ID ?? "").trim();
  const threadCheck = validateSafeArg(targetThread, "thread", 512);
  if (!threadCheck.ok) {
    return { ok: false, error: "delta.fork requires thread (or DELTA_CURRENT_THREAD_ID)" };
  }

  const args = ["--json", "thread", "fork"];
  if (opts.name !== undefined && String(opts.name).trim() !== "") {
    const nameCheck = validateSafeArg(opts.name, "name", 256);
    if (!nameCheck.ok) return { ok: false, error: nameCheck.error };
    args.push("--name", nameCheck.value);
  }
  if (opts.subthread) args.push("--subthread");
  if (opts.sharedWorktrees) args.push("--shared-worktrees");
  if (opts.atVersion !== undefined && String(opts.atVersion).trim() !== "") {
    const vCheck = validateSafeArg(opts.atVersion, "atVersion", 256);
    if (!vCheck.ok) return { ok: false, error: vCheck.error };
    args.push("--at-version", vCheck.value);
  }
  if (opts.fromVersion !== undefined && String(opts.fromVersion).trim() !== "") {
    const fvCheck = validateSafeArg(opts.fromVersion, "fromVersion", 256);
    if (!fvCheck.ok) return { ok: false, error: fvCheck.error };
    args.push("--from-version", fvCheck.value);
  }
  if (opts.atAnchor !== undefined && String(opts.atAnchor).trim() !== "") {
    const aCheck = validateSafeArg(opts.atAnchor, "atAnchor", 256);
    if (!aCheck.ok) return { ok: false, error: aCheck.error };
    args.push("--at-anchor", aCheck.value);
  }
  if (opts.revertToAnchor) args.push("--revert-to-anchor");
  if (opts.revertNotice !== undefined) {
    if (opts.revertNotice !== "record" && opts.revertNotice !== "omit") {
      return { ok: false, error: `Invalid revertNotice '${String(opts.revertNotice)}' (expected record|omit)` };
    }
    args.push("--revert-notice", opts.revertNotice);
  }
  args.push("--", threadCheck.value);

  return execDeltaJson(args, {
    cwd: opts.cwd,
    env,
    timeoutMs: opts.timeoutMs,
    signal,
  });
}

export async function runDeltaMerge(
  child: string,
  opts: { into?: string; cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
  signal?: AbortSignal,
): Promise<DeltaCommandResult> {
  const env = opts.env ?? process.env;
  const childCheck = validateSafeArg(child, "child", 512);
  if (!childCheck.ok) return { ok: false, error: childCheck.error };
  const dest = String(opts.into ?? env.DELTA_CURRENT_THREAD_ID ?? "").trim();
  const intoCheck = validateSafeArg(dest, "into", 512);
  if (!intoCheck.ok) {
    return { ok: false, error: "delta.merge requires { into } (or DELTA_CURRENT_THREAD_ID)" };
  }

  const args = ["--json", "thread", "merge", "--into", intoCheck.value, "--", childCheck.value];
  return execDeltaJson(args, {
    cwd: opts.cwd,
    env,
    timeoutMs: opts.timeoutMs,
    signal,
  });
}

export async function runDeltaAliasCommit(
  newRev: string,
  oldRev: string,
  opts: { onto?: string; cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
  signal?: AbortSignal,
): Promise<DeltaCommandResult> {
  const newCheck = validateSafeArg(newRev, "newRev", 512);
  if (!newCheck.ok) return { ok: false, error: newCheck.error };
  const oldCheck = validateSafeArg(oldRev, "oldRev", 512);
  if (!oldCheck.ok) return { ok: false, error: oldCheck.error };

  const args = ["--json", "commit", "alias", "--to", oldCheck.value];
  if (opts.onto !== undefined && String(opts.onto).trim() !== "") {
    const ontoCheck = validateSafeArg(opts.onto, "onto", 256);
    if (!ontoCheck.ok) return { ok: false, error: ontoCheck.error };
    args.push("--onto", ontoCheck.value);
  }
  args.push("--", newCheck.value);

  return execDeltaJson(args, {
    cwd: opts.cwd,
    env: opts.env,
    timeoutMs: opts.timeoutMs,
    signal,
  });
}
