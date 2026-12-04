// 3-Plane Node 24 Chronos Concurrency, Main-Thread Freeze & Cross-Process TOCTOU Runner.
// Executes seeded schedules in isolated shallow CoW / temp workspaces, analyzes cross-PID
// POSIX O_APPEND JSONL ledgers across all 3 planes, and verifies 2x deterministic replay.

import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";

const PRELOAD_URL = new URL("./chronos-preload.mjs", import.meta.url).href;

const SKIP_CLONE_ENTRIES = new Set([
  ".git",
  ".hg",
  ".svn",
  ".next",
  ".turbo",
  "coverage",
  "target",
  ".pytest_cache",
  "__pycache__",
]);

const SYMLINK_DEP_ENTRIES = new Set(["node_modules", ".venv", "venv"]);

export interface ChronosScheduleOptions {
  cmd?: string;
  fn?: string;
  setup?: string;
  actor?: string;
  invariant?: string;
  testCode?: string;
  testNear?: string;
  cwd: string;
  schedules?: number;
  actors?: number;
  seed?: string;
  faults?: string[];
  asyncPct?: boolean;
  stallThresholdMs?: number;
  timeoutMs?: number;
  perScheduleTimeoutMs?: number;
  actorTimeoutMs?: number;
  env?: Record<string, string>;
}

export interface ChronosLedgerEvent {
  pid: number;
  actor?: string;
  actorIndex?: number;
  tsNs?: string;
  plane?: "A" | "B" | "C";
  op: string;
  path?: string;
  from?: string;
  target?: string;
  hasLock?: boolean;
  port?: number;
  host?: string;
  sqlOrOp?: string;
  durationMs?: number;
  freezeMs?: number;
  probeTimeoutMs?: number;
  detail?: string;
  kind?: string;
  id?: number;
  priority?: number;
  step?: number;
  inverted?: boolean;
}

export type ChronosViolationKind =
  | "MAIN_THREAD_FREEZE_DURING_SERVER"
  | "EVENT_LOOP_STALL"
  | "LOST_UPDATE_TOCTOU"
  | "UNSERIALIZED_CONFIG_CLOBBER"
  | "ASSERTION_OR_EXIT_FAIL"
  | "SETUP_ERROR"
  | "TIMEOUT";

export interface ChronosViolation {
  kind: ChronosViolationKind;
  summary: string;
  swimlane: string[];
  details?: Record<string, unknown>;
}

export interface ChronosScheduleResult {
  ok: boolean;
  status: "pass" | "violation" | "untested_contention" | "setup_error";
  contentionTested: boolean;
  sharedPathsCount: number;
  sharedPaths: string[];
  actors: number;
  schedulesRun: number;
  failingSeed: string | null;
  reproducible: boolean;
  violations: ChronosViolation[];
  planesCovered: string[];
  skipped: string[];
  text: string;
}

interface ActorRunOutcome {
  actorId: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}

interface SingleScheduleOutcome {
  seed: string;
  failed: boolean;
  setupFailed?: boolean;
  violations: ChronosViolation[];
  actors: ActorRunOutcome[];
  events: ChronosLedgerEvent[];
  sharedPaths: string[];
  elapsedMs: number;
}

function extractConciseErrorLine(stderr: string, stdout: string, fallback: string): string {
  const combined = [stderr, stdout].filter(Boolean).join("\n");
  const lines = combined
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const errLine =
    lines.find((l) => /^(?:[A-Za-z0-9_]*Error|AssertionError|Uncaught(?:\s+[A-Za-z0-9_]*Error)?)\s*:/i.test(l))
    || lines.find((l) => /\b(?:TypeError|ReferenceError|SyntaxError|RangeError|AssertionError|Error)\s*:/i.test(l))
    || lines.find((l) => !l.startsWith("file://") && !l.startsWith("at ") && !l.startsWith("Node.js ") && !/^\^+$/.test(l))
    || lines[0]
    || fallback;
  return errLine.slice(0, 240);
}

// ---------------------------------------------------------------------------
// Deterministic 64-bit Seed Generation
// ---------------------------------------------------------------------------

function hashString64(raw: string): bigint {
  let h = 0xcbf29ce484222325n;
  for (let i = 0; i < raw.length; i++) {
    h ^= BigInt(raw.charCodeAt(i));
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return h || 1n;
}

function nextSeed64(state: bigint): bigint {
  let s = (state & 0xffffffffffffffffn) || 0x9e3779b97f4a7c15n;
  s ^= s >> 12n;
  s ^= (s << 25n) & 0xffffffffffffffffn;
  s ^= s >> 27n;
  return (s * 0x2545f4914f6cdd1dn) & 0xffffffffffffffffn;
}

export function normalizeHexSeed(seed: string): string {
  const trimmed = String(seed ?? "").trim();
  if (!trimmed || trimmed === "0" || trimmed === "0x0") return "0x0";
  if (/^0x[0-9a-fA-F]+$/.test(trimmed)) {
    return `0x${trimmed.slice(2).toLowerCase()}`;
  }
  if (/^\d+$/.test(trimmed)) {
    return `0x${(BigInt(trimmed) & 0xffffffffffffffffn).toString(16)}`;
  }
  return `0x${hashString64(trimmed).toString(16).padStart(16, "0")}`;
}

export function generateChronosSeeds(count: number, explicitSeed?: string): string[] {
  if (typeof explicitSeed === "string" && explicitSeed.trim()) {
    return [normalizeHexSeed(explicitSeed)];
  }
  const n = Math.max(1, Math.min(256, Math.floor(count) || 24));
  const seeds: string[] = [];
  let cur = 0x4f9a2c11a3b7d901n;
  for (let i = 0; i < n; i++) {
    cur = nextSeed64(cur ^ BigInt(i + 1));
    seeds.push(`0x${cur.toString(16).padStart(16, "0")}`);
  }
  return seeds;
}

// ---------------------------------------------------------------------------
// Isolated Shallow CoW / Temp Workspace Cloning (Zero Target Repo Dirt)
// ---------------------------------------------------------------------------

function cloneEntryCoW(src: string, dst: string): void {
  if (process.platform === "darwin") {
    try {
      execFileSync("cp", ["-cR", src, dst], { stdio: "ignore", timeout: 5_000 });
      return;
    } catch {
      // Fall through to cpSync if cross-volume or non-APFS.
    }
  }
  cpSync(src, dst, { recursive: true, force: true });
}

function createIsolatedWorkspace(sourceCwd: string, dstDir: string): void {
  mkdirSync(dstDir, { recursive: true, mode: 0o700 });
  if (!existsSync(sourceCwd)) return;
  let entries: string[];
  try {
    entries = readdirSync(sourceCwd);
  } catch {
    return;
  }
  for (const name of entries) {
    if (SKIP_CLONE_ENTRIES.has(name)) continue;
    const srcPath = join(sourceCwd, name);
    const dstPath = join(dstDir, name);
    try {
      const st = lstatSync(srcPath);
      if (SYMLINK_DEP_ENTRIES.has(name) && (st.isDirectory() || st.isSymbolicLink())) {
        symlinkSync(srcPath, dstPath);
        continue;
      }
      if (st.isSymbolicLink()) {
        cpSync(srcPath, dstPath, { verbatimSymlinks: true });
        continue;
      }
      cloneEntryCoW(srcPath, dstPath);
    } catch {
      // Best-effort skip unreadable transient entries.
    }
  }
}

// ---------------------------------------------------------------------------
// Cross-Process Ledger Parsing & 3-Plane Oracle Analyzer
// ---------------------------------------------------------------------------

export function parseChronosLedger(rawText: string): ChronosLedgerEvent[] {
  const events: ChronosLedgerEvent[] = [];
  for (const line of String(rawText || "").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === "object" && typeof obj.op === "string") {
        events.push(obj as ChronosLedgerEvent);
      }
    } catch {
      // Skip malformed partial line if any.
    }
  }
  events.sort((a, b) => {
    const ta = a.tsNs ? BigInt(a.tsNs) : 0n;
    const tb = b.tsNs ? BigInt(b.tsNs) : 0n;
    if (ta < tb) return -1;
    if (ta > tb) return 1;
    return 0;
  });
  return events;
}

function formatRelMs(tsNs: string | undefined, baseNs: bigint): string {
  if (!tsNs) return "+0.0ms";
  try {
    const deltaNs = BigInt(tsNs) - baseNs;
    const ms = Number(deltaNs) / 1_000_000;
    return `+${Math.max(0, ms).toFixed(1)}ms`;
  } catch {
    return "+0.0ms";
  }
}

function stripEphemeralSchedPrefix(p?: string, schedDir?: string): string {
  if (!p) return "<unknown>";
  const norm = p.replace(/\\/g, "/");
  if (schedDir) {
    const normSched = schedDir.replace(/\\/g, "/").replace(/\/+$/, "");
    if (norm.startsWith(`${normSched}/`)) return norm.slice(normSched.length + 1);
    const privateSched = normSched.startsWith("/var/") ? `/private${normSched}` : normSched;
    if (norm.startsWith(`${privateSched}/`)) return norm.slice(privateSched.length + 1);
  }
  const stripped = norm.replace(/^\/(?:private\/)?(?:var\/folders\/[^/]+\/[^/]+\/T|tmp)\/jeito-chronos-[^/]+\/sched-[^/]+\//, "");
  return stripped || norm;
}

function shortPathLabel(p?: string, schedDir?: string): string {
  if (!p) return "<unknown>";
  const clean = stripEphemeralSchedPrefix(p, schedDir);
  const parts = clean.split("/").filter(Boolean);
  if (parts.length <= 2) return clean;
  return parts.slice(-2).join("/");
}

export function analyzeChronosLedger(
  events: ChronosLedgerEvent[],
  opts: { stallThresholdMs?: number; schedDir?: string } = {},
): ChronosViolation[] {
  const stallThresholdMs = opts.stallThresholdMs ?? 150;
  const schedDir = opts.schedDir;
  const violations: ChronosViolation[] = [];
  const baseNs = events.length > 0 && events[0]!.tsNs ? BigInt(events[0]!.tsNs) : 0n;

  // --- Plane A: Worker Loopback Probe Freezes & Sync/Event-Loop Stalls ---
  const freezes = events.filter((e) => e.op === "MAIN_THREAD_FREEZE_DURING_SERVER");
  const syncStalls = events.filter(
    (e) => (e.op === "sync_stall" || e.op === "event_loop_stall") && (e.durationMs ?? 0) >= stallThresholdMs,
  );
  const listenEvents = events.filter((e) => e.op === "server_listen");

  if (freezes.length > 0) {
    const first = freezes[0]!;
    const matchingSync = syncStalls.find((s) => s.pid === first.pid);
    const stallMs = matchingSync?.durationMs ?? first.freezeMs ?? stallThresholdMs;
    const swimlane: string[] = [];
    const listenEv = listenEvents.find((l) => l.pid === first.pid && l.port === first.port);
    if (listenEv) {
      swimlane.push(
        `[${formatRelMs(listenEv.tsNs, baseNs)}] pid:${listenEv.pid} (${listenEv.actor || "main"}) LISTEN loopback:${listenEv.port}`,
      );
    }
    swimlane.push(
      `[${formatRelMs(first.tsNs, baseNs)}] worker -> loopback:${first.port} HTTP GET /health TIMED OUT (${first.probeTimeoutMs ?? 100}ms) while main thread blocked in ${first.sqlOrOp || "sync_op"}`,
    );
    if (matchingSync) {
      swimlane.push(
        `[${formatRelMs(matchingSync.tsNs, baseNs)}] pid:${matchingSync.pid} ${matchingSync.sqlOrOp || "sync_op"} returned after ${matchingSync.durationMs}ms`,
      );
    }
    violations.push({
      kind: "MAIN_THREAD_FREEZE_DURING_SERVER",
      summary: `${first.sqlOrOp || "sync_op"} blocked main thread ~${stallMs}ms while server listening on port ${first.port} (external loopback probe timed out after ${first.probeTimeoutMs ?? 100}ms)`,
      swimlane,
      details: {
        sqlOrOp: first.sqlOrOp,
        port: first.port,
        stallMs,
        probeTimeoutMs: first.probeTimeoutMs ?? 100,
      },
    });
  } else if (syncStalls.length > 0) {
    const sortedStalls = [...syncStalls].sort((a, b) => {
      const ap = (a.port ?? 0) > 0 ? 0 : 1;
      const bp = (b.port ?? 0) > 0 ? 0 : 1;
      if (ap !== bp) return ap - bp;
      return (b.durationMs ?? 0) - (a.durationMs ?? 0);
    });
    const worstStall = sortedStalls[0]!;
    const opLabel = stripEphemeralSchedPrefix(worstStall.sqlOrOp || "main_thread_stall", schedDir);
    const portSuffix = (worstStall.port ?? 0) > 0 ? ` while server listening on port ${worstStall.port}` : "";
    violations.push({
      kind: "EVENT_LOOP_STALL",
      summary: `${opLabel} blocked event loop for ${worstStall.durationMs}ms (>= ${stallThresholdMs}ms threshold)${portSuffix}`,
      swimlane: [
        `[${formatRelMs(worstStall.tsNs, baseNs)}] pid:${worstStall.pid} (${worstStall.actor || "actor"}) ${opLabel} stalled ${worstStall.durationMs}ms${(worstStall.port ?? 0) > 0 ? ` (port ${worstStall.port})` : ""}`,
      ],
      details: {
        sqlOrOp: opLabel,
        port: worstStall.port ?? 0,
        stallMs: worstStall.durationMs,
        thresholdMs: stallThresholdMs,
      },
    });
  }

  // --- Plane B: Cross-Process TOCTOU & Unserialized Config Clobber ---
  // Track per-path cross-PID read -> other-PID write -> original-PID unlocked write.
  const fsEvents = events.filter(
    (e) =>
      e.plane === "B"
      && (e.op === "read" || e.op === "write" || e.op === "rename" || e.op === "append")
      && e.path
      && !isToolchainCacheOrLogPath(e.path),
  );
  // Per path: map of pid -> last unlocked read event & whether another pid wrote since that read.
  interface PendingReadState {
    readEv: ChronosLedgerEvent;
    interveningWrite?: ChronosLedgerEvent;
  }
  const pendingByPath = new Map<string, Map<number, PendingReadState>>();
  const detectedToctouPaths = new Set<string>();
  const unlockedWritersByPath = new Map<string, Map<number, ChronosLedgerEvent>>();

  for (const ev of fsEvents) {
    const targetPath = ev.path!;
    // Ignore ephemeral temp files (`.tmp` / `.lock`) as primary TOCTOU targets;
    // their rename onto the real target path IS tracked via ev.op === "rename" with ev.path === target.
    const base = basename(targetPath);
    if (base.endsWith(".tmp") || base.endsWith(".lock")) continue;

    if (ev.op === "read") {
      if (!ev.hasLock) {
        let byPid = pendingByPath.get(targetPath);
        if (!byPid) {
          byPid = new Map();
          pendingByPath.set(targetPath, byPid);
        }
        byPid.set(ev.pid, { readEv: ev });
      }
      continue;
    }

    // ev.op === "write" || ev.op === "rename" || ev.op === "append"
    // Restrict UNSERIALIZED_CONFIG_CLOBBER to write/rename (blind O_APPEND without prior read is safe).
    if (!ev.hasLock && (ev.op === "write" || ev.op === "rename")) {
      let writers = unlockedWritersByPath.get(targetPath);
      if (!writers) {
        writers = new Map();
        unlockedWritersByPath.set(targetPath, writers);
      }
      writers.set(ev.pid, ev);
    }

    const byPid = pendingByPath.get(targetPath);
    if (byPid) {
      const ownState = byPid.get(ev.pid);
      if (ownState && ownState.interveningWrite && !ev.hasLock && !detectedToctouPaths.has(targetPath)) {
        detectedToctouPaths.add(targetPath);
        const r = ownState.readEv;
        const wOther = ownState.interveningWrite;
        const cleanPath = stripEphemeralSchedPrefix(targetPath, schedDir);
        const shortLabel = shortPathLabel(targetPath, schedDir);
        const swimlane = [
          `[${formatRelMs(r.tsNs, baseNs)}] pid:${r.pid} (${r.actor || "actor"}) READ   ${shortLabel} (unlocked)`,
          `[${formatRelMs(wOther.tsNs, baseNs)}] pid:${wOther.pid} (${wOther.actor || "actor"}) ${wOther.op.toUpperCase()} ${shortLabel} (concurrent update)`,
          `[${formatRelMs(ev.tsNs, baseNs)}] pid:${ev.pid} (${ev.actor || "actor"}) ${ev.op.toUpperCase()} ${shortLabel} (LOST UPDATE — overwrote stale read!)`,
        ];
        violations.push({
          kind: "LOST_UPDATE_TOCTOU",
          summary: `Cross-process TOCTOU lost update on ${shortLabel}: pid:${r.pid} read before pid:${wOther.pid} wrote, then pid:${ev.pid} overwrote without lock`,
          swimlane,
          details: {
            path: cleanPath,
            clobberedPid: wOther.pid,
            clobberingPid: ev.pid,
          },
        });
      }
      // Clear this PID's own pending read (it just wrote), and mark every OTHER PID's pending read as stale!
      byPid.delete(ev.pid);
      for (const [otherPid, state] of byPid.entries()) {
        if (otherPid !== ev.pid && !state.interveningWrite) {
          state.interveningWrite = ev;
        }
      }
    }
  }

  // Secondary Plane B oracle: UNSERIALIZED_CONFIG_CLOBBER when 2+ distinct PIDs write same unlocked path
  // and no LOST_UPDATE_TOCTOU was already recorded for it (e.g. blind write-over-write clobber or freeze failover).
  for (const [targetPath, writers] of unlockedWritersByPath.entries()) {
    if (detectedToctouPaths.has(targetPath)) continue;
    if (writers.size >= 2) {
      const list = Array.from(writers.values());
      const cleanPath = stripEphemeralSchedPrefix(targetPath, schedDir);
      const shortLabel = shortPathLabel(targetPath, schedDir);
      violations.push({
        kind: "UNSERIALIZED_CONFIG_CLOBBER",
        summary: `Unserialized concurrent unlocked writes to ${shortLabel} by ${writers.size} PIDs (${list.map((w) => `pid:${w.pid}`).join(", ")})`,
        swimlane: list.map(
          (w) => `[${formatRelMs(w.tsNs, baseNs)}] pid:${w.pid} (${w.actor || "actor"}) ${w.op.toUpperCase()} ${shortLabel} (unlocked)`,
        ),
        details: {
          path: cleanPath,
          pids: list.map((w) => w.pid),
        },
      });
    }
  }

  return violations;
}

const FILE_MUTATING_OPS = new Set([
  "write",
  "rename",
  "append",
  "unlink",
  "open_write",
  "lock_acquire",
  "sqlite_touch",
]);
const DIR_ONLY_MUTATING_OPS = new Set(["mkdir", "rm"]);

function buildSystemTempRoots(): Set<string> {
  const roots = new Set<string>(["/", "/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp"]);
  const rawTmp = tmpdir().replace(/\\/g, "/").replace(/\/+$/, "");
  if (rawTmp) roots.add(rawTmp);
  try {
    const realTmp = realpathSync(tmpdir()).replace(/\\/g, "/").replace(/\/+$/, "");
    if (realTmp) roots.add(realTmp);
  } catch {}
  return roots;
}

const SYSTEM_TEMP_ROOTS = buildSystemTempRoots();

function isSystemTempRoot(normDir: string): boolean {
  if (!normDir) return true;
  const clean = normDir.replace(/\/+$/, "") || "/";
  if (SYSTEM_TEMP_ROOTS.has(clean)) return true;
  if (/^\/(?:private\/)?var\/folders\/[^/]+\/[^/]+\/T$/.test(clean)) return true;
  return false;
}

const TOOLCHAIN_CACHE_OR_LOG_RE =
  /(?:^|\/)(?:\.npm|\.pnpm-store|\.yarn|\.cache|\.cargo|\.rustup)(?:\/|$)|\/Library\/Caches(?:\/|$)|\/node_modules\/\.cache(?:\/|$)/;

function isToolchainCacheOrLogPath(rawPath: string): boolean {
  const norm = rawPath.replace(/\\/g, "/");
  return TOOLCHAIN_CACHE_OR_LOG_RE.test(norm);
}

export function analyzeChronosSharedContention(
  events: ChronosLedgerEvent[],
  opts: { schedDir?: string } = {},
): { sharedPaths: string[]; sharedPathsCount: number } {
  const actorSetPerPath = new Map<string, Set<string>>();
  const actorSetPerDir = new Map<string, Set<string>>();

  const recordPath = (rawPath: string | undefined, actorKey: string, includeParentDir: boolean) => {
    if (!rawPath) return;
    const norm = rawPath.replace(/\\/g, "/").replace(/\/+$/, "");
    if (!norm || isToolchainCacheOrLogPath(norm)) return;
    let set = actorSetPerPath.get(norm);
    if (!set) {
      set = new Set<string>();
      actorSetPerPath.set(norm, set);
    }
    set.add(actorKey);

    if (includeParentDir) {
      const parent = dirname(norm).replace(/\\/g, "/").replace(/\/+$/, "");
      if (parent && !isSystemTempRoot(parent)) {
        let dirSet = actorSetPerDir.get(parent);
        if (!dirSet) {
          dirSet = new Set<string>();
          actorSetPerDir.set(parent, dirSet);
        }
        dirSet.add(actorKey);
      }
    }
  };

  for (const ev of events) {
    if (ev.plane !== "B") continue;
    const actorKey = typeof ev.actorIndex === "number"
      ? `idx:${ev.actorIndex}`
      : (ev.actor ? `actor:${ev.actor}` : `pid:${ev.pid}`);
    if (FILE_MUTATING_OPS.has(ev.op)) {
      recordPath(ev.path, actorKey, true);
      if (ev.op === "lock_acquire" && ev.target && ev.target !== ev.path) {
        recordPath(ev.target, actorKey, true);
      }
    } else if (DIR_ONLY_MUTATING_OPS.has(ev.op)) {
      recordPath(ev.path, actorKey, false);
    }
  }

  const shared = new Set<string>();
  for (const [p, set] of actorSetPerPath.entries()) {
    if (set.size >= 2) shared.add(stripEphemeralSchedPrefix(p, opts.schedDir));
  }
  if (shared.size === 0) {
    // Include shared target directories when actors write temp/lock files in the same shared dir.
    for (const [dir, set] of actorSetPerDir.entries()) {
      if (set.size >= 2) shared.add(stripEphemeralSchedPrefix(dir, opts.schedDir));
    }
  }
  const list = Array.from(shared).sort().slice(0, 20);
  return { sharedPaths: list, sharedPathsCount: list.length };
}

// ---------------------------------------------------------------------------
// Single Schedule Execution (1 or N Concurrent Actors)
// ---------------------------------------------------------------------------

function buildNodeOptionsWithPreload(existingNodeOptions?: string): string {
  const importFlag = `--import ${PRELOAD_URL}`;
  const trimmed = String(existingNodeOptions || "").trim();
  if (!trimmed) return importFlag;
  if (trimmed.includes(PRELOAD_URL)) return trimmed;
  return `${importFlag} ${trimmed}`;
}

function spawnActor(params: {
  command: string;
  cwd: string;
  env: Record<string, string | undefined>;
  actorId: string;
  timeoutMs: number;
}): Promise<ActorRunOutcome> {
  return new Promise((resolvePromise) => {
    const child = spawn("/bin/sh", ["-c", params.command], {
      cwd: params.cwd,
      env: params.env as NodeJS.ProcessEnv,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const MAX_CAPTURE = 64 * 1024;
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_CAPTURE) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_CAPTURE) stderr += chunk.toString("utf8");
    });

    const killTree = () => {
      if (typeof child.pid === "number") {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {}
        }
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, params.timeoutMs);

    const finish = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({
        actorId: params.actorId,
        exitCode,
        signal,
        timedOut,
        stdout,
        stderr,
      });
    };

    child.on("close", (code, signal) => finish(code, signal));
    child.on("error", (err) => {
      stderr += `\n${err instanceof Error ? err.message : String(err)}`;
      finish(1, null);
    });
  });
}

function writeInlineChronosScript(schedDir: string, filename: string, rawCode: string, sharedDir: string): string {
  const trimmed = rawCode.trim();
  const isFnLike = /^(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][A-Za-z0-9_$]*\s*=>)/.test(trimmed);
  const isBareIndexParam = /^(?:async\s+)?(?:function(?:\s+\w+)?\s*\(\s*(?:i|idx|index|actorIndex|actorIdx)\s*\)|\(\s*(?:i|idx|index|actorIndex|actorIdx)\s*\)\s*=>|(?:i|idx|index|actorIndex|actorIdx)\s*=>)/.test(trimmed);
  const source = [
    `import * as fs from "node:fs";`,
    `import * as fsp from "node:fs/promises";`,
    `import * as path from "node:path";`,
    `import assert from "node:assert/strict";`,
    `const __ctx = {`,
    `  dir: ${JSON.stringify(sharedDir)},`,
    `  cwd: process.cwd(),`,
    `  actorIndex: Number.parseInt(process.env.JEITO_CHRONOS_ACTOR_INDEX || "0", 10) || 0,`,
    `  actorId: process.env.JEITO_CHRONOS_ACTOR_ID || "actor-1",`,
    `  actors: Number.parseInt(process.env.JEITO_CHRONOS_ACTORS || "1", 10) || 1,`,
    `  fs,`,
    `  fsp,`,
    `  path,`,
    `  assert,`,
    `};`,
    isFnLike
      ? isBareIndexParam
        ? `const __fn = (${trimmed});\nconst __res = await __fn(__ctx.actorIndex, __ctx);\nif (__res === false) { throw new Error("Chronos inline invariant returned false"); }\n`
        : `const __fn = (${trimmed});\nconst __res = await __fn(__ctx, __ctx.actorIndex);\nif (__res === false) { throw new Error("Chronos inline invariant returned false"); }\n`
      : `const __fn = async ({ dir, cwd, actorIndex, actorId, actors }) => {\n${trimmed}\n};\nconst __res = await __fn(__ctx);\nif (__res === false) { throw new Error("Chronos inline invariant returned false"); }\n`,
  ].join("\n");
  const filePath = join(schedDir, filename);
  writeFileSync(filePath, source, { encoding: "utf8", mode: 0o600 });
  return `${JSON.stringify(process.execPath)} --no-warnings --experimental-strip-types ${JSON.stringify(filePath)}`;
}

function buildCommandForSchedule(options: ChronosScheduleOptions, schedDir: string, sharedDir?: string): string {
  if (typeof options.actor === "string" && options.actor.trim()) {
    const dir = sharedDir || join(schedDir, ".chronos-shared");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return writeInlineChronosScript(schedDir, ".chronos-actor-runner.mjs", options.actor, dir);
  }
  if (typeof options.cmd === "string" && options.cmd.trim()) {
    return options.cmd.trim();
  }
  if (typeof options.testCode === "string" && options.testCode.trim()) {
    const rawCode = options.testCode;
    const nearRel = typeof options.testNear === "string" ? options.testNear.trim() : "";
    const targetDir = nearRel ? resolve(schedDir, dirname(nearRel)) : schedDir;
    const safeDir = targetDir.startsWith(schedDir) ? targetDir : schedDir;
    mkdirSync(safeDir, { recursive: true, mode: 0o700 });
    const runnerPath = join(safeDir, `.chronos-probe-test-${randomUUID().slice(0, 6)}.mjs`);
    writeFileSync(runnerPath, rawCode, { encoding: "utf8", mode: 0o600 });
    const usesNodeTest = /\bfrom\s+["']node:test["']|\brequire\(["']node:test["']\)/.test(rawCode);
    const args = ["--no-warnings", "--experimental-strip-types", ...(usesNodeTest ? ["--test"] : []), runnerPath];
    return `${JSON.stringify(process.execPath)} ${args.map((a) => JSON.stringify(a)).join(" ")}`;
  }
  if (typeof options.fn === "string" && options.fn.trim()) {
    const runnerPath = join(schedDir, ".chronos-fn-runner.mjs");
    const rawFn = options.fn.trim();
    const modMatch = /^([^:\s]+)::([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(rawFn);
    const runnerSource = modMatch
      ? `import { pathToFileURL } from "node:url";\nimport { resolve } from "node:path";\nconst mod = await import(pathToFileURL(resolve(${JSON.stringify(modMatch[1])})).href);\nawait mod[${JSON.stringify(modMatch[2])}]();\n`
      : `const __fn = async () => {\n${rawFn}\n};\nawait __fn();\n`;
    writeFileSync(runnerPath, runnerSource, { encoding: "utf8", mode: 0o600 });
    return `${JSON.stringify(process.execPath)} --experimental-strip-types ${JSON.stringify(runnerPath)}`;
  }
  throw new Error("runChronosSchedule requires either `cmd`, `actor`, `testCode`, or `fn`");
}

async function executeOneSchedule(params: {
  options: ChronosScheduleOptions;
  baseCloneDir: string;
  workRoot: string;
  scheduleIndex: number;
  seed: string;
  actors: number;
  faults: string[];
  stallThresholdMs: number;
  perScheduleTimeoutMs: number;
}): Promise<SingleScheduleOutcome> {
  const t0 = performance.now();
  const schedDir = join(params.workRoot, `sched-${params.scheduleIndex}-${randomUUID().slice(0, 6)}`);
  const logPath = join(params.workRoot, `ledger-${params.scheduleIndex}-${randomUUID().slice(0, 6)}.jsonl`);
  cloneEntryCoW(params.baseCloneDir, schedDir);

  const sharedDir = join(schedDir, ".chronos-shared");
  const isInlineMode = Boolean(typeof params.options.actor === "string" && params.options.actor.trim());
  if (isInlineMode) {
    mkdirSync(sharedDir, { recursive: true, mode: 0o700 });
  }
  const command = buildCommandForSchedule(params.options, schedDir, sharedDir);
  const inheritedEnv: Record<string, string | undefined> = { ...process.env };
  delete inheritedEnv.NODE_TEST_CONTEXT;
  const baseEnv: Record<string, string | undefined> = {
    ...inheritedEnv,
    ...(params.options.env || {}),
    NODE_OPTIONS: buildNodeOptionsWithPreload(params.options.env?.NODE_OPTIONS ?? process.env.NODE_OPTIONS),
    JEITO_CHRONOS_ACTIVE: "1",
    JEITO_CHRONOS_LOG: logPath,
    JEITO_SCHEDULE_SEED: params.seed,
    JEITO_CHRONOS_FAULTS: params.faults.join(","),
    JEITO_CHRONOS_STALL_THRESHOLD_MS: String(params.stallThresholdMs),
    JEITO_CHRONOS_TOCTOU: params.actors >= 2 || params.faults.includes("toctou") ? "1" : "0",
    JEITO_CHRONOS_ACTORS: String(params.actors),
    JEITO_CHRONOS_SCHEDULE_DIR: schedDir,
    ...(params.options.asyncPct === false ? { JEITO_CHRONOS_PCT: "0" } : {}),
  };

  try {
    if (isInlineMode && typeof params.options.setup === "string" && params.options.setup.trim()) {
      const setupCmd = writeInlineChronosScript(schedDir, ".chronos-setup-runner.mjs", params.options.setup, sharedDir);
      const setupOutcome = await spawnActor({
        command: setupCmd,
        cwd: schedDir,
        env: { ...process.env, ...(params.options.env || {}), JEITO_CHRONOS_ACTORS: String(params.actors) },
        actorId: "setup",
        timeoutMs: params.perScheduleTimeoutMs,
      });
      if (setupOutcome.timedOut || setupOutcome.exitCode !== 0) {
        const msg = setupOutcome.timedOut
          ? `setup timed out after ${params.perScheduleTimeoutMs}ms`
          : extractConciseErrorLine(setupOutcome.stderr, setupOutcome.stdout, `exit code ${setupOutcome.exitCode}`);
        return {
          seed: params.seed,
          failed: true,
          setupFailed: true,
          violations: [{
            kind: setupOutcome.timedOut ? "TIMEOUT" : "SETUP_ERROR",
            summary: `setup failed: ${msg}`,
            swimlane: [`[setup] ${msg}`],
            details: { actorId: "setup", exitCode: setupOutcome.exitCode, stderr: setupOutcome.stderr.slice(0, 800) },
          }],
          actors: [setupOutcome],
          events: [],
          sharedPaths: [],
          elapsedMs: Math.round(performance.now() - t0),
        };
      }
    }
    const actorPromises: Array<Promise<ActorRunOutcome>> = [];
    for (let a = 0; a < params.actors; a++) {
      const actorId = `actor-${a + 1}`;
      actorPromises.push(
        spawnActor({
          command,
          cwd: schedDir,
          env: {
            ...baseEnv,
            JEITO_CHRONOS_ACTOR_ID: actorId,
            JEITO_CHRONOS_ACTOR_INDEX: String(a),
          },
          actorId,
          timeoutMs: params.perScheduleTimeoutMs,
        }),
      );
    }

    const actors = await Promise.all(actorPromises);
    const rawLog = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
    const events = parseChronosLedger(rawLog);
    const violations = analyzeChronosLedger(events, { stallThresholdMs: params.stallThresholdMs, schedDir });
    const contention = analyzeChronosSharedContention(events, { schedDir });

    if (
      isInlineMode
      && typeof params.options.invariant === "string"
      && params.options.invariant.trim()
      && actors.every((a) => !a.timedOut && a.exitCode === 0)
    ) {
      const invCmd = writeInlineChronosScript(schedDir, ".chronos-invariant-runner.mjs", params.options.invariant, sharedDir);
      const invOutcome = await spawnActor({
        command: invCmd,
        cwd: schedDir,
        env: { ...process.env, ...(params.options.env || {}), JEITO_CHRONOS_ACTORS: String(params.actors) },
        actorId: "invariant",
        timeoutMs: params.perScheduleTimeoutMs,
      });
      if (invOutcome.timedOut || invOutcome.exitCode !== 0) {
        const lines = (invOutcome.stderr || invOutcome.stdout).split("\n").map((l) => l.trim()).filter(Boolean);
        const errLine = lines.find((l) => /^[A-Za-z0-9_]*Error:|AssertionError|Uncaught/.test(l)) || lines[0] || `exit code ${invOutcome.exitCode}`;
        violations.push({
          kind: invOutcome.timedOut ? "TIMEOUT" : "ASSERTION_OR_EXIT_FAIL",
          summary: `invariant failed: ${errLine.slice(0, 160)}`,
          swimlane: [`[invariant] ${errLine.slice(0, 160)}`],
          details: { actorId: "invariant", exitCode: invOutcome.exitCode, stderr: invOutcome.stderr.slice(0, 600) },
        });
      }
    }

    const baseNs = events.length > 0 && events[0]!.tsNs ? BigInt(events[0]!.tsNs) : 0n;
    const pctEvents = events.filter((e) => e.plane === "C" && e.op === "pct_dispatch");

    for (const actor of actors) {
      if (actor.timedOut) {
        violations.push({
          kind: "TIMEOUT",
          summary: `${actor.actorId} timed out after ${params.perScheduleTimeoutMs}ms`,
          swimlane: pctEvents.slice(-6).map(
            (e) =>
              `[${formatRelMs(e.tsNs, baseNs)}] step:${e.step} ${e.kind}#${e.id} prio=${e.priority}${e.inverted ? " [PCT_INVERTED]" : ""}`,
          ),
        });
      } else if (actor.exitCode !== 0) {
        const lines = (actor.stderr || actor.stdout)
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean);
        const errLine =
          lines.find((l) => /^[A-Za-z0-9_]*Error:|AssertionError|Uncaught/.test(l)) ||
          lines.find((l) => !l.startsWith("file://") && !l.startsWith("at ") && /(?:RACE_BUG|FAIL|Assertion)/i.test(l)) ||
          lines[0] ||
          `exit code ${actor.exitCode}`;
        const swimlane = pctEvents.slice(-8).map(
          (e) =>
            `[${formatRelMs(e.tsNs, baseNs)}] step:${e.step} ${e.kind}#${e.id} prio=${e.priority}${e.inverted ? " [PCT_INVERTED]" : ""}`,
        );
        swimlane.push(`[exit] ${actor.actorId} exited ${actor.exitCode}: ${errLine.slice(0, 140)}`);
        violations.push({
          kind: "ASSERTION_OR_EXIT_FAIL",
          summary: `${actor.actorId} failed (exit ${actor.exitCode}): ${errLine.slice(0, 140)}`,
          swimlane,
          details: { actorId: actor.actorId, exitCode: actor.exitCode, stderr: actor.stderr.slice(0, 600) },
        });
      }
    }

    return {
      seed: params.seed,
      failed: violations.length > 0,
      violations,
      actors,
      events,
      sharedPaths: contention.sharedPaths,
      elapsedMs: Math.round(performance.now() - t0),
    };
  } finally {
    try {
      rmSync(schedDir, { recursive: true, force: true });
    } catch {}
    try {
      rmSync(logPath, { force: true });
    } catch {}
  }
}

// ---------------------------------------------------------------------------
// Public Entrypoint: runChronosSchedule
// ---------------------------------------------------------------------------

function formatChronosText(result: Omit<ChronosScheduleResult, "text">): string {
  const lines: string[] = [];
  const header = result.status === "setup_error"
    ? `[CHRONOS SETUP_ERROR] setup failed before actors ran (not a race violation)`
    : result.status === "untested_contention"
      ? `[CHRONOS UNTESTED_CONTENTION: ${result.actors} actors touched 0 shared paths (disjoint per-actor tmpdirs?); point all actors at one shared directory/file to test real contention]`
      : result.ok
        ? `[CHRONOS PASS] ${result.schedulesRun} schedules clean · planes=[${result.planesCovered.join(", ")}]${result.actors >= 2 ? ` · sharedPaths=${result.sharedPathsCount}` : ""}`
        : `[CHRONOS VIOLATION] seed=${result.failingSeed} reproducible=${result.reproducible ? "2/2" : "no"} (${result.schedulesRun} schedules)`;
  lines.push(header);
  for (const v of result.violations) {
    lines.push(`- ${v.kind}: ${v.summary}`);
    for (const row of v.swimlane.slice(0, 8)) {
      lines.push(`    ${row}`);
    }
  }
  lines.push(`planesCovered: ${result.planesCovered.join(", ")} | skipped: ${result.skipped.join(", ")}`);
  return lines.join("\n");
}

export async function runChronosSchedule(options: ChronosScheduleOptions): Promise<ChronosScheduleResult> {
  const sourceCwd = resolve(options.cwd || process.cwd());
  const actors = Math.max(1, Math.min(8, Math.floor(options.actors ?? 1)));
  const requestedSchedules = Math.max(1, Math.min(128, Math.floor(options.schedules ?? 24)));
  const faults = Array.isArray(options.faults) ? options.faults.map((f) => String(f).trim()).filter(Boolean) : [];
  const stallThresholdMs = Math.max(20, Math.floor(options.stallThresholdMs ?? 150));
  const explicitActorTimeout = typeof options.actorTimeoutMs === "number" && Number.isFinite(options.actorTimeoutMs)
    ? Math.floor(options.actorTimeoutMs)
    : (typeof options.perScheduleTimeoutMs === "number" && Number.isFinite(options.perScheduleTimeoutMs)
        ? Math.floor(options.perScheduleTimeoutMs)
        : undefined);
  const defaultActorTimeoutMs = 15_000;
  const totalBudgetMs = Math.max(
    500,
    Math.floor(options.timeoutMs ?? Math.max(30_000, (explicitActorTimeout ?? defaultActorTimeoutMs) * 2)),
  );
  const perScheduleTimeoutMs = Math.max(
    400,
    explicitActorTimeout !== undefined
      ? explicitActorTimeout
      : Math.min(defaultActorTimeoutMs, totalBudgetMs),
  );

  const seeds = generateChronosSeeds(requestedSchedules, options.seed);
  const pctActive = options.asyncPct !== false && seeds.some((s) => s !== "0x0");
  const planesCovered = [
    "worker_stall_probe",
    "cross_process_toctou",
    ...(pctActive ? ["async_pct_d3"] : []),
  ];
  const skipped = [
    "v8_microtask_queue",
    "native_cpp_threadpool",
    "external_network_hosts",
    ...(options.asyncPct === false ? ["async_pct_d3"] : []),
  ];
  const workRoot = join(tmpdir(), `jeito-chronos-${randomUUID().slice(0, 10)}`);
  const baseCloneDir = join(workRoot, "base");
  mkdirSync(workRoot, { recursive: true, mode: 0o700 });

  const startMs = performance.now();
  let schedulesRun = 0;
  let firstFailure: SingleScheduleOutcome | null = null;
  const aggregatedSharedPaths = new Set<string>();

  try {
    createIsolatedWorkspace(sourceCwd, baseCloneDir);

    const batchSize = actors >= 2 ? 2 : 4;
    for (let i = 0; i < seeds.length; i += batchSize) {
      if (firstFailure) break;
      if (i > 0 && performance.now() - startMs >= totalBudgetMs) break;

      const slice = seeds.slice(i, i + batchSize);
      const batchResults = await Promise.all(
        slice.map((seed, offset) =>
          executeOneSchedule({
            options,
            baseCloneDir,
            workRoot,
            scheduleIndex: i + offset,
            seed,
            actors,
            faults,
            stallThresholdMs,
            perScheduleTimeoutMs,
          }),
        ),
      );

      for (const outcome of batchResults) {
        schedulesRun++;
        for (const sp of outcome.sharedPaths) aggregatedSharedPaths.add(sp);
        if (outcome.failed && !firstFailure) {
          firstFailure = outcome;
        }
      }
    }

    let reproducible = false;
    const isSetupError = Boolean(firstFailure?.setupFailed);
    if (firstFailure && !isSetupError) {
      const primaryKind = firstFailure.violations[0]?.kind;
      const [repro1, repro2] = await Promise.all([
        executeOneSchedule({
          options,
          baseCloneDir,
          workRoot,
          scheduleIndex: 9001,
          seed: firstFailure.seed,
          actors,
          faults,
          stallThresholdMs,
          perScheduleTimeoutMs,
        }),
        executeOneSchedule({
          options,
          baseCloneDir,
          workRoot,
          scheduleIndex: 9002,
          seed: firstFailure.seed,
          actors,
          faults,
          stallThresholdMs,
          perScheduleTimeoutMs,
        }),
      ]);
      const matches = (r: SingleScheduleOutcome) =>
        r.failed && (!primaryKind || r.violations.some((v) => v.kind === primaryKind));
      reproducible = matches(repro1) && matches(repro2);
    }

    const sharedPaths = Array.from(aggregatedSharedPaths).sort().slice(0, 20);
    const sharedPathsCount = sharedPaths.length;
    const untestedContention = !firstFailure && actors >= 2 && sharedPathsCount === 0;
    const status: ChronosScheduleResult["status"] = isSetupError
      ? "setup_error"
      : firstFailure
        ? "violation"
        : untestedContention
          ? "untested_contention"
          : "pass";
    const contentionTested = actors >= 2 ? sharedPathsCount > 0 : false;

    const core: Omit<ChronosScheduleResult, "text"> = {
      ok: !firstFailure && !untestedContention,
      status,
      contentionTested,
      sharedPathsCount,
      sharedPaths,
      actors,
      schedulesRun,
      failingSeed: firstFailure && !isSetupError ? firstFailure.seed : null,
      reproducible,
      violations: firstFailure ? firstFailure.violations : [],
      planesCovered,
      skipped,
    };

    return {
      ...core,
      text: formatChronosText(core),
    };
  } finally {
    try {
      rmSync(workRoot, { recursive: true, force: true });
    } catch {}
  }
}
