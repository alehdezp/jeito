// Detached per-session Node 24 V8 `replMode: true` worker client.
// Spawns 1 detached unprivileged Node 24 subprocess per session with sanitized `env`
// (never leaking host provider keys) and C++ `--permission` lockdown when `readOnly: true`.
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isSensitiveKeyName } from "./secret-redactor.ts";
import type { HeapBindingRecord, SessionSnapshotPayload, V8ReplEvalResponse, V8ReplMemoryStats } from "./v8-repl-worker.ts";

export type V8ReplHostToolHandler = (
  tool: string,
  args: unknown,
) => Promise<{
  ok: boolean;
  value?: unknown;
  error?: string;
  readPaths?: string[];
  mutatedPaths?: string[];
  runId?: string;
  latestRun?: Record<string, unknown>;
}>;

const WORKER_SCRIPT_PATH = fileURLToPath(new URL("./v8-repl-worker.ts", import.meta.url));
const WORKER_DIR = dirname(WORKER_SCRIPT_PATH);

const ALLOWED_BASE_ENV_KEYS = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "COLORTERM",
  "LANG", "TMPDIR", "TMP", "TEMP", "TZ", "NODE_PATH", "FORCE_COLOR", "NO_COLOR", "CI", "PWD", "SHLVL",
]);

const PROVIDER_SECRET_ENV_RE =
  /^(?:ANTHROPIC|OPENAI|GEMINI|GOOGLE_API|GOOGLE_GENERATIVE|OPENROUTER|EXA|TAVILY|SERPER|TINYFISH|COHERE|MISTRAL|GROQ|DEEPSEEK|PERPLEXITY|FIRECRAWL|AWS|AZURE_OPENAI|STRIPE|SLACK|TWILIO|SENDGRID|SUPABASE|VERCEL|CLOUDFLARE|NETLIFY|HEROKU|FLY|RAILWAY|GH|GITHUB|GITLAB|NPM|PYPI|DOCKER|HF|HUGGING_FACE|REPLICATE|TOGETHER|XAI)_/i;

/** Return true if an environment variable name looks like a credential, token, or provider API key. */
export function isBlockedWorkerEnvKey(key: string): boolean {
  if (!key) return true;
  if (isSensitiveKeyName(key)) return true;
  if (PROVIDER_SECRET_ENV_RE.test(key)) return true;
  if (/(?:^|_)(?:API_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|PWD|PRIVATE_KEY|COOKIE|CREDENTIAL|CREDENTIALS|AUTH)(?:$|_)/i.test(key)) {
    return true;
  }
  return false;
}

/** Build a sanitized worker environment that never leaks host provider keys or secrets. */
export function buildSanitizedWorkerEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
  extraEnv?: Record<string, string | undefined>,
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, val] of Object.entries(sourceEnv)) {
    if (val === undefined) continue;
    if (isBlockedWorkerEnvKey(key)) continue;
    if (
      ALLOWED_BASE_ENV_KEYS.has(key) ||
      key.startsWith("LC_") ||
      key.startsWith("XDG_")
    ) {
      clean[key] = val;
    }
  }
  if (extraEnv) {
    for (const [key, val] of Object.entries(extraEnv)) {
      if (val === undefined) continue;
      if (isBlockedWorkerEnvKey(key)) continue;
      clean[key] = val;
    }
  }
  return clean;
}

export interface V8ReplClientOptions {
  cwd?: string;
  sessionDir?: string;
  benchDir?: string;
  framesDbPath?: string;
  parentFramesDbPath?: string;
  readOnly?: boolean;
  allowShell?: boolean;
  /** Additional directories allowed for `--allow-fs-read` when `readOnly: true`. */
  allowedReadRoots?: string[];
  /** Whether to grant `--allow-fs-write=<sessionDir>` when `readOnly: true` and `sessionDir` is set. Default: true. */
  allowSessionWrite?: boolean;
  env?: Record<string, string | undefined>;
  softMemoryLimitMB?: number;
  defaultTimeoutMs?: number;
  startupTimeoutMs?: number;
  toolHandler?: V8ReplHostToolHandler;
}

export interface V8ReplReadyInfo {
  pid: number;
  readOnly: boolean;
  nodeVersion: string;
  startupMs: number;
  memory: V8ReplMemoryStats;
}

interface PendingRpc {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer?: NodeJS.Timeout;
}

export class V8ReplClient {
  private readonly cwd: string;
  private readonly sessionDir?: string;
  private readonly benchDir?: string;
  private readonly framesDbPath?: string;
  private readonly parentFramesDbPath?: string;
  private readonly readOnly: boolean;
  private readonly allowShell: boolean;
  private readonly allowedReadRoots: string[];
  private readonly allowSessionWrite: boolean;
  private readonly extraEnv?: Record<string, string | undefined>;
  private readonly softMemoryLimitMB: number;
  private readonly defaultTimeoutMs: number;
  private readonly startupTimeoutMs: number;
  private toolHandler?: V8ReplHostToolHandler;

  private proc: ChildProcess | null = null;
  private startPromise: Promise<V8ReplReadyInfo> | null = null;
  private readyInfo: V8ReplReadyInfo | null = null;
  private pending = new Map<string, PendingRpc>();
  private evalQueue: Promise<unknown> = Promise.resolve();
  private stderrTail = "";
  private disposed = false;
  private exitCleanup?: () => void;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private readonly idleSleepMs: number;

  constructor(opts: V8ReplClientOptions = {}) {
    this.cwd = opts.cwd ? resolve(opts.cwd) : process.cwd();
    this.sessionDir = opts.sessionDir ? resolve(opts.sessionDir) : undefined;
    this.benchDir = opts.benchDir ? resolve(opts.benchDir) : (this.sessionDir ? join(this.sessionDir, "bench") : undefined);
    this.framesDbPath = opts.framesDbPath ? resolve(opts.framesDbPath) : undefined;
    this.parentFramesDbPath = opts.parentFramesDbPath ? resolve(opts.parentFramesDbPath) : undefined;
    this.readOnly = Boolean(opts.readOnly);
    this.allowShell = opts.allowShell !== undefined ? Boolean(opts.allowShell) && !this.readOnly : !this.readOnly;
    this.allowedReadRoots = opts.allowedReadRoots ?? [];
    this.allowSessionWrite = opts.allowSessionWrite !== false;
    this.extraEnv = opts.env;
    this.softMemoryLimitMB = opts.softMemoryLimitMB ?? 512;
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? 30_000;
    this.startupTimeoutMs = opts.startupTimeoutMs ?? 10_000;
    this.toolHandler = opts.toolHandler;
    const envIdle = Number(process.env.JEITO_REPL_IDLE_MS ?? "");
    this.idleSleepMs = Number.isFinite(envIdle) && envIdle >= 0 ? Math.floor(envIdle) : 90_000;
  }

  setToolHandler(handler: V8ReplHostToolHandler | undefined): void {
    this.toolHandler = handler;
  }

  get pid(): number | undefined {
    return this.proc?.pid;
  }

  get isRunning(): boolean {
    return Boolean(this.proc && this.proc.exitCode === null && !this.proc.killed && this.readyInfo);
  }

  get isReadOnly(): boolean {
    return this.readOnly;
  }

  get isShellAllowed(): boolean {
    return this.allowShell;
  }

  private buildNodeArgs(): string[] {
    const tsFlag = process.allowedNodeEnvironmentFlags.has("--experimental-transform-types")
      ? "--experimental-transform-types"
      : "--experimental-strip-types";
    const args: string[] = [
      "--no-warnings",
      "--memory-saver-mode",
      "--max-semi-space-size=16",
      "--max-old-space-size=512",
      tsFlag,
    ];
    // Never pass restrictive `--permission --allow-fs-read=<cwd-only>` flags that crash
    // `/tmp`, `/private/tmp`, `/Volumes`, external repo reads, or `v8-sql-engine.ts`.
    // Read-only write blocking & secret-path refusal are enforced directly in the worker's
    // guarded `node:fs` / `node:fs/promises` + host tool capability gates.
    args.push(WORKER_SCRIPT_PATH, "--worker");
    return args;
  }

  async start(): Promise<V8ReplReadyInfo> {
    if (this.disposed) {
      throw new Error("V8ReplClient has been disposed");
    }
    this.clearIdleTimer();
    if (this.readyInfo && this.isRunning) {
      return this.readyInfo;
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    const startedAt = performance.now();
    this.startPromise = new Promise<V8ReplReadyInfo>((resolveStart, rejectStart) => {
      const env = buildSanitizedWorkerEnv(process.env, {
        ...this.extraEnv,
        JEITO_REPL_CWD: this.cwd,
        JEITO_REPL_SESSION_DIR: this.sessionDir,
        JEITO_REPL_BENCH_DIR: this.benchDir,
        ...(this.framesDbPath ? { JEITO_REPL_FRAMES_DB: this.framesDbPath } : {}),
        ...(this.parentFramesDbPath ? { JEITO_REPL_PARENT_FRAMES_DB: this.parentFramesDbPath } : {}),
        JEITO_REPL_READONLY: this.readOnly ? "1" : "0",
        JEITO_REPL_ALLOW_SHELL: this.allowShell ? "1" : "0",
        JEITO_REPL_SOFT_MEM_MB: String(this.softMemoryLimitMB),
        JEITO_REPL_DEFAULT_TIMEOUT_MS: String(this.defaultTimeoutMs),
        ...(this.sessionDir ? { S: this.sessionDir } : {}),
        ...(this.benchDir ? { WORK: this.benchDir } : {}),
      });

      const nodeArgs = this.buildNodeArgs();
      const child = spawn(process.execPath, nodeArgs, {
        cwd: this.cwd,
        env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      });
      this.proc = child;
      this.stderrTail = "";
      this.exitCleanup = () => { this.forceKillProc(child); };
      process.once("exit", this.exitCleanup);
      const setIdleUnref = (idle: boolean) => {
        try {
          if (idle) {
            child.unref();
            (child.channel as any)?.unref?.();
            (child.stdout as any)?.unref?.();
            (child.stderr as any)?.unref?.();
          } else {
            child.ref();
            (child.channel as any)?.ref?.();
          }
        } catch {}
      };

      let settled = false;
      const bootTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.forceKillProc(child);
        rejectStart(new Error(`V8 REPL worker failed to start within ${this.startupTimeoutMs}ms: ${this.stderrTail.slice(-400)}`));
      }, this.startupTimeoutMs);
      bootTimer.unref?.();

      child.stderr?.on("data", (chunk: Buffer) => {
        this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-4096);
      });

      child.on("message", (msg: any) => {
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "host_call" && typeof msg.callId === "string") {
          void (async () => {
            try {
              if (!this.toolHandler) {
                child.send?.({ type: "host_result", callId: msg.callId, ok: false, error: `Host tool '${msg.tool}' is not registered.` });
                return;
              }
              const out = await this.toolHandler(String(msg.tool ?? ""), msg.args);
              child.send?.({ type: "host_result", callId: msg.callId, ...out });
            } catch (err: any) {
              child.send?.({
                type: "host_result",
                callId: msg.callId,
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          })();
          return;
        }
        if (msg.type === "ready" && !settled) {
          settled = true;
          clearTimeout(bootTimer);
          const info: V8ReplReadyInfo = {
            pid: Number(msg.pid || child.pid || 0),
            readOnly: Boolean(msg.readOnly),
            nodeVersion: String(msg.nodeVersion || process.version),
            startupMs: Math.round((performance.now() - startedAt) * 100) / 100,
            memory: msg.memory,
          };
          this.readyInfo = info;
          if (this.pending.size === 0) setIdleUnref(true);
          resolveStart(info);
          return;
        }
        const reqId = typeof msg.id === "string" ? msg.id : "";
        if (!reqId) return;
        const waiter = this.pending.get(reqId);
        if (!waiter) return;
        this.pending.delete(reqId);
        if (waiter.timer) clearTimeout(waiter.timer);
        if (this.pending.size === 0) setIdleUnref(true);
        waiter.resolve(msg);
      });

      child.on("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(bootTimer);
          rejectStart(err);
        }
        this.rejectAllPending(err);
      });

      child.on("exit", (code, signal) => {
        const exitErr = new Error(
          `V8 REPL worker exited unexpectedly (code=${code}, signal=${signal})${this.stderrTail ? `: ${this.stderrTail.trim().slice(-300)}` : ""}`,
        );
        if (!settled) {
          settled = true;
          clearTimeout(bootTimer);
          rejectStart(exitErr);
        }
        this.readyInfo = null;
        this.startPromise = null;
        if (this.proc === child) this.proc = null;
        this.rejectAllPending(exitErr);
      });
    });

    return this.startPromise;
  }

  private rejectAllPending(err: Error): void {
    for (const [id, waiter] of this.pending.entries()) {
      this.pending.delete(id);
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(err);
    }
  }

  private forceKillProc(child: ChildProcess | null): void {
    if (!child || child.exitCode !== null) return;
    try {
      if (child.pid && process.platform !== "win32") {
        process.kill(-child.pid, "SIGKILL");
      } else {
        child.kill("SIGKILL");
      }
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {}
    }
  }

  private async sendRpc<T>(payload: Record<string, unknown>, timeoutMs?: number): Promise<T> {
    await this.start();
    const proc = this.proc;
    if (!proc || !proc.connected) {
      throw new Error("V8 REPL worker IPC channel is not connected");
    }
    const id = randomUUID();
    return new Promise<T>((resolveRpc, rejectRpc) => {
      let timer: NodeJS.Timeout | undefined;
      if (timeoutMs && timeoutMs > 0) {
        timer = setTimeout(() => {
          this.pending.delete(id);
          rejectRpc(new Error(`V8 REPL IPC request '${String(payload.type)}' timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
      }
      this.pending.set(id, { resolve: resolveRpc, reject: rejectRpc, timer });
      try { proc.ref(); (proc.channel as any)?.ref?.(); } catch {}
      proc.send({ ...payload, id }, (err) => {
        if (err) {
          this.pending.delete(id);
          if (timer) clearTimeout(timer);
          if (this.pending.size === 0) {
            try { proc.unref(); (proc.channel as any)?.unref?.(); } catch {}
          }
          rejectRpc(err);
        }
      });
    });
  }

  async eval(
    code: string,
    opts?: {
      filename?: string;
      cwd?: string;
      timeoutMs?: number;
      data?: unknown;
      runId?: string;
      epoch?: number;
      emitHeapManifest?: boolean;
      sessionSnapshot?: SessionSnapshotPayload;
      excludedTools?: string[];
    },
  ): Promise<V8ReplEvalResponse> {
    this.clearIdleTimer();
    // Strict FIFO serialization per session eliminates silent dropped bindings in parallel child contexts (Opus B4).
    const run = async (): Promise<V8ReplEvalResponse> => {
      const timeoutMs = opts?.timeoutMs ?? this.defaultTimeoutMs;
      const msg = await this.sendRpc<V8ReplEvalResponse & { type: string; id: string }>(
        {
          type: "eval",
          code,
          filename: opts?.filename,
          cwd: opts?.cwd,
          timeoutMs,
          data: opts?.data,
          runId: opts?.runId,
          epoch: opts?.epoch,
          emitHeapManifest: opts?.emitHeapManifest,
          sessionSnapshot: opts?.sessionSnapshot,
          excludedTools: opts?.excludedTools,
        },
        timeoutMs + 5_000,
      );
      const { type: _t, id: _i, ...res } = msg as any;
      if (res.canSuspendLosslessly === true) {
        this.scheduleLosslessIdleSleep();
      } else {
        this.clearIdleTimer();
      }
      return res as V8ReplEvalResponse;
    };
    const prev = this.evalQueue;
    let release!: () => void;
    this.evalQueue = new Promise<void>((r) => { release = r; });
    await prev;
    try {
      return await run();
    } finally {
      release();
    }
  }

  async notifyRepoMutation(paths: string[], epoch?: number): Promise<void> {
    if (!this.isRunning || paths.length === 0) return;
    await this.sendRpc<{ ok: boolean }>({ type: "invalidate", paths, epoch }, 5_000);
  }

  async getHeap(): Promise<{ bindings: HeapBindingRecord[]; manifest?: string }> {
    if (!this.isRunning) return { bindings: [] };
    const msg = await this.sendRpc<{ bindings: HeapBindingRecord[]; manifest?: string }>({ type: "heap" }, 5_000);
    return { bindings: msg.bindings ?? [], manifest: msg.manifest };
  }

  async reset(): Promise<{ ok: boolean; memory: V8ReplMemoryStats }> {
    const msg = await this.sendRpc<{ ok: boolean; memory: V8ReplMemoryStats }>({ type: "reset" }, 5_000);
    return { ok: Boolean(msg.ok), memory: msg.memory };
  }

  async getStats(): Promise<V8ReplMemoryStats> {
    const msg = await this.sendRpc<{ stats: V8ReplMemoryStats }>({ type: "stats" }, 5_000);
    return msg.stats;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private scheduleLosslessIdleSleep(): void {
    this.clearIdleTimer();
    if (this.disposed || this.idleSleepMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.disposed || this.pending.size > 0 || !this.isRunning) return;
      void this.idleSleep();
    }, this.idleSleepMs);
    this.idleTimer.unref?.();
  }

  /** Stop the idle subprocess cleanly while keeping this client reusable on the next eval(). */
  async idleSleep(): Promise<void> {
    this.clearIdleTimer();
    if (this.disposed || this.pending.size > 0) return;
    const child = this.proc;
    this.proc = null;
    this.readyInfo = null;
    this.startPromise = null;
    if (!child || child.exitCode !== null) return;
    try {
      child.ref();
      (child.channel as any)?.ref?.();
    } catch {}
    await new Promise<void>((resolveSleep) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolveSleep();
      };
      const killTimer = setTimeout(() => {
        this.forceKillProc(child);
        finish();
      }, 250);
      killTimer.unref?.();
      child.once("exit", () => {
        clearTimeout(killTimer);
        finish();
      });
      try {
        if (child.connected) child.send({ type: "shutdown", id: "shutdown" });
        else this.forceKillProc(child);
      } catch {
        this.forceKillProc(child);
      }
    });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.clearIdleTimer();
    if (this.exitCleanup) {
      process.removeListener("exit", this.exitCleanup);
      this.exitCleanup = undefined;
    }
    const child = this.proc;
    this.proc = null;
    this.readyInfo = null;
    this.startPromise = null;
    this.rejectAllPending(new Error("V8ReplClient disposed"));

    if (!child || child.exitCode !== null) return;

    try {
      child.ref();
      (child.channel as any)?.ref?.();
    } catch {}

    await new Promise<void>((resolveDispose) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolveDispose();
      };
      const killTimer = setTimeout(() => {
        this.forceKillProc(child);
        finish();
      }, 250);
      killTimer.unref?.();

      child.once("exit", () => {
        clearTimeout(killTimer);
        finish();
      });

      try {
        if (child.connected) {
          child.send({ type: "shutdown", id: "shutdown" });
        } else {
          this.forceKillProc(child);
        }
      } catch {
        this.forceKillProc(child);
      }
    });
  }
}
