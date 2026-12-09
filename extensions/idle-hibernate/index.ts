import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const SUPERVISOR_PID_KEY = Symbol.for("pi-idle-hibernate/supervisor-pid");
export const TIMER_KEY = Symbol.for("pi-idle-hibernate/timer");
export const UNSUB_INPUT_KEY = Symbol.for("pi-idle-hibernate/unsub-input");
export const SUBAGENTS_RUNTIME_KEY = Symbol.for("pi-subagents/runtime");
export const SHELL_ACTIVE_JOBS_KEY = Symbol.for("pi.jeito.shellActiveJobs.v1");
export const PRE_HIBERNATE_HOOKS_KEY = Symbol.for("pi.jeito.preHibernateHooks.v1");

const DEFAULT_IDLE_MS = 10 * 60 * 1000;
const CHECK_INTERVAL_MS = 60 * 1000;
const PRE_HIBERNATE_TIMEOUT_MS = 2_000;

type GlobalSlots = Record<symbol, unknown>;

export interface IdleHibernateOptions {
  ppid?: number;
  env?: NodeJS.ProcessEnv;
  stateDir?: string;
  herdrRequest?: <T = any>(method: string, params: Record<string, unknown>, timeoutMs?: number) => Promise<T | null>;
}

/**
 * Resolve the local `pi-sup` binary relative to this extension (`bin/pi-sup`)
 * or fallback to `~/.local/libexec/pi-sup`. Zero hardcoded personal paths.
 */
export function resolveSupervisorBinary(home = os.homedir()): string {
  const localBin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "bin", "pi-sup");
  if (fs.existsSync(localBin)) return localBin;
  return path.join(home, ".local", "libexec", "pi-sup");
}

/**
 * Read and validate `PI_HIBERNATE_SUPERVISOR_PID`.
 * Requires `ppid === Number(supervisorPid)` so a PID leaked to grandchild
 * processes or subagents can NEVER false-trigger hibernation.
 */
export function readSupervisorPid(
  env: NodeJS.ProcessEnv = process.env,
  ppid: number = process.ppid,
): string | undefined {
  const g = globalThis as unknown as GlobalSlots;
  const cached = g[SUPERVISOR_PID_KEY];
  if (typeof cached === "string" && /^\d+$/.test(cached)) {
    return Number(cached) === ppid ? cached : undefined;
  }

  const raw = env.PI_HIBERNATE_SUPERVISOR_PID;
  if (raw && /^\d+$/.test(raw)) {
    // Do not leak supervisor PID to bash jobs or child processes.
    delete env.PI_HIBERNATE_SUPERVISOR_PID;
    if (Number(raw) !== ppid) {
      return undefined;
    }
    g[SUPERVISOR_PID_KEY] = raw;
    return raw;
  }
  return undefined;
}

function getIdleThresholdMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PI_HIBERNATE_IDLE_MS;
  if (!raw) return DEFAULT_IDLE_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 5_000 ? parsed : DEFAULT_IDLE_MS;
}

function getStateDir(customStateDir?: string): string {
  return customStateDir ?? path.join(os.homedir(), ".local", "state", "pi-hibernate");
}

export function getActiveShellJobCount(): number {
  const g = globalThis as unknown as GlobalSlots;
  const slot = g[SHELL_ACTIVE_JOBS_KEY];
  if (typeof slot === "function") {
    try {
      const count = Number((slot as () => unknown)());
      return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
    } catch {
      return 0;
    }
  }
  if (typeof slot === "number" && Number.isFinite(slot) && slot > 0) {
    return Math.floor(slot);
  }
  return 0;
}

export function hasActiveSubagents(): boolean {
  const g = globalThis as unknown as GlobalSlots;
  const rt = g[SUBAGENTS_RUNTIME_KEY] as { runningSubagents?: { size?: number } } | undefined;
  return (rt?.runningSubagents?.size ?? 0) > 0;
}

/**
 * Invoke every registered pre-hibernate cleanup callback (e.g. `codeweave-pi`'s
 * `shutdownAllLspServices`) bounded by a strict timeout so hibernation never hangs.
 */
export async function runPreHibernateHooks(timeoutMs = PRE_HIBERNATE_TIMEOUT_MS): Promise<number> {
  const g = globalThis as unknown as GlobalSlots;
  const hooks = g[PRE_HIBERNATE_HOOKS_KEY];
  if (!(hooks instanceof Set) || hooks.size === 0) return 0;

  let ran = 0;
  const tasks: Promise<unknown>[] = [];
  for (const fn of [...hooks]) {
    if (typeof fn !== "function") continue;
    ran += 1;
    tasks.push(
      Promise.resolve()
        .then(() => (fn as () => unknown)())
        .catch(() => {}),
    );
  }
  if (tasks.length === 0) return 0;

  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled(tasks),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
  return ran;
}

function defaultHerdrRequest<T = any>(
  method: string,
  params: Record<string, unknown>,
  timeoutMs = 1500,
  env: NodeJS.ProcessEnv = process.env,
): Promise<T | null> {
  const sockPath = env.HERDR_SOCKET_PATH;
  if (env.HERDR_ENV !== "1" || !sockPath) return Promise.resolve(null);

  return new Promise((resolve) => {
    const endpoint = process.platform === "win32" ? `\\\\.\\pipe\\${sockPath}` : sockPath;
    const sock = net.createConnection(endpoint);
    let settled = false;
    let buf = "";

    const finish = (val: T | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(val);
    };

    const timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref?.();
    sock.on("error", () => finish(null));
    sock.on("connect", () => {
      const id = `hibernate-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      sock.write(JSON.stringify({ id, method, params }) + "\n");
    });
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      try {
        const msg = JSON.parse(buf.slice(0, nl));
        finish((msg?.result ?? null) as T | null);
      } catch {
        finish(null);
      }
    });
  });
}

export default function idleHibernate(pi: ExtensionAPI, options: IdleHibernateOptions = {}) {
  const env = options.env ?? process.env;
  const ppid = options.ppid ?? process.ppid;
  const supervisorPid = readSupervisorPid(env, ppid);
  const paneId = env.HERDR_PANE_ID;

  // <0.01ms fast-exit when not running under `pi-sup` in a Herdr TUI pane:
  // registers 0 timers, 0 handlers, 0 commands, 0 tokens.
  if (!supervisorPid || env.HERDR_ENV !== "1" || !env.HERDR_SOCKET_PATH || !paneId || env.PI_SUBAGENT_ID || env.PI_SUBAGENT_SESSION) {
    return;
  }

  const herdrRequest =
    options.herdrRequest
    ?? (<T = any>(method: string, params: Record<string, unknown>, timeoutMs = 1500) =>
      defaultHerdrRequest<T>(method, params, timeoutMs, env));

  const g = globalThis as unknown as GlobalSlots;
  const prevTimer = g[TIMER_KEY] as ReturnType<typeof setInterval> | undefined;
  if (prevTimer) clearInterval(prevTimer);
  const prevUnsub = g[UNSUB_INPUT_KEY] as (() => void) | undefined;
  if (typeof prevUnsub === "function") prevUnsub();

  let isTui = false;
  let lastCtx: ExtensionContext | null = null;
  let lastActivityAt = Date.now();
  let hibernating = false;
  let lastAutoBlock = "none";
  let inputTouches = 0;

  const touch = () => {
    lastActivityAt = Date.now();
  };

  async function attemptHibernate(ctx: ExtensionContext, manual: boolean): Promise<string | null> {
    if (hibernating) return "already hibernating";
    if (!isTui || env.PI_HIBERNATE === "0") return "hibernation disabled";
    if (!ctx.isIdle()) return "agent is busy";
    if (ctx.hasPendingMessages()) return "pending messages queued";
    const editorText = typeof ctx.ui.getEditorText === "function" ? ctx.ui.getEditorText() : "";
    const rawDraftIdle = env.PI_HIBERNATE_DRAFT_IDLE_MS;
    const draftIdleMs = rawDraftIdle === "0"
      ? Number.POSITIVE_INFINITY
      : (rawDraftIdle && Number.isFinite(Number(rawDraftIdle)) && Number(rawDraftIdle) >= 5_000
        ? Number(rawDraftIdle)
        : 60 * 60 * 1000);
    if (!manual && editorText.trim().length > 0 && (Date.now() - lastActivityAt) < draftIdleMs) {
      return "unsent editor text";
    }
    if (hasActiveSubagents()) return "active subagents present";

    const activeJobs = getActiveShellJobCount();
    if (activeJobs > 0) return `active background shell jobs (${activeJobs})`;

    const sessionFile = ctx.sessionManager.getSessionFile();
    if (!sessionFile) return "ephemeral session (--no-session)";
    const hasPersistedFile = fs.existsSync(sessionFile);
    const hasMessages = ctx.sessionManager.getEntries().some((e) => e.type === "message");
    if (!hasPersistedFile && hasMessages) {
      return "ephemeral session (unsaved messages)";
    }
    const resumeTarget = hasPersistedFile ? sessionFile : "FRESH";

    const paneInfo = await herdrRequest<{ pane?: { focused?: boolean; agent_status?: string } }>(
      "pane.get",
      { pane_id: paneId },
    );
    if (!paneInfo?.pane) return "herdr pane unavailable";

    const { focused, agent_status: agentStatus } = paneInfo.pane;
    if (agentStatus === "working" || agentStatus === "blocked") {
      touch();
      return `pane status is ${agentStatus}`;
    }
    if (!manual && focused) {
      touch();
      return "pane is focused";
    }

    hibernating = true;
    try {
      const readRes = await herdrRequest<{ read?: { text?: string } }>("pane.read", {
        pane_id: paneId,
        source: "visible",
        format: "ansi",
      });
      const screenText = readRes?.read?.text ?? "";

      const stateDir = getStateDir(options.stateDir);
      fs.mkdirSync(stateDir, { recursive: true });
      const armPath = path.join(stateDir, `${supervisorPid}.arm`);
      const armTmp = `${armPath}.tmp`;
      const screenPath = path.join(stateDir, `${supervisorPid}.screen`);
      const screenTmp = `${screenPath}.tmp`;

      fs.writeFileSync(screenTmp, screenText, "utf8");
      fs.renameSync(screenTmp, screenPath);

      const draftPath = path.join(stateDir, `${supervisorPid}.draft`);
      if (editorText.trim().length > 0) {
        const draftTmp = `${draftPath}.tmp`;
        fs.writeFileSync(
          draftTmp,
          JSON.stringify({ sessionFile: resumeTarget, text: editorText, savedAt: Date.now() }),
          { encoding: "utf8", mode: 0o600 },
        );
        fs.renameSync(draftTmp, draftPath);
      } else {
        try { fs.unlinkSync(draftPath); } catch {}
      }

      fs.writeFileSync(armTmp, `${resumeTarget}\n${paneId}\n`, "utf8");
      fs.renameSync(armTmp, armPath);

      // Cleanly close warm LSP servers and other pre-hibernate hooks before shutdown.
      await runPreHibernateHooks();
      ctx.shutdown();
      return null;
    } catch (err) {
      hibernating = false;
      return err instanceof Error ? err.message : String(err);
    }
  }

  pi.on("session_start", (_event, ctx) => {
    isTui = (ctx as { mode?: string } | undefined)?.mode === "tui";
    lastCtx = ctx;
    touch();
    if (!isTui) return;

    const oldUnsub = g[UNSUB_INPUT_KEY] as (() => void) | undefined;
    if (typeof oldUnsub === "function") oldUnsub();
    let swallowLeadingEnterUntil = 0;
    try {
      const stateDir = getStateDir(options.stateDir);
      const draftPath = path.join(stateDir, `${supervisorPid}.draft`);
      if (fs.existsSync(draftPath)) {
        const rawDraft = fs.readFileSync(draftPath, "utf8");
        try { fs.unlinkSync(draftPath); } catch {}
        const parsed = JSON.parse(rawDraft) as { sessionFile?: string; text?: string };
        const currentSession = ctx.sessionManager.getSessionFile() ?? "FRESH";
        if (
          parsed
          && typeof parsed.text === "string"
          && parsed.text.length > 0
          && (parsed.sessionFile === currentSession || (parsed.sessionFile === "FRESH" && !fs.existsSync(currentSession)))
          && typeof ctx.ui.setEditorText === "function"
        ) {
          const cur = typeof ctx.ui.getEditorText === "function" ? ctx.ui.getEditorText() : "";
          ctx.ui.setEditorText(cur ? `${parsed.text}${cur}` : parsed.text);
          swallowLeadingEnterUntil = Date.now() + 250;
        }
      }
    } catch {}
    if (typeof ctx.ui.onTerminalInput === "function") {
      g[UNSUB_INPUT_KEY] = ctx.ui.onTerminalInput((chunk?: string) => {
        inputTouches += 1;
        touch();
        if (swallowLeadingEnterUntil > 0) {
          const active = Date.now() <= swallowLeadingEnterUntil;
          swallowLeadingEnterUntil = 0;
          if (active && (chunk === "\r" || chunk === "\n")) {
            return { consume: true } as any;
          }
        }
        return undefined;
      });
    }

    const oldTimer = g[TIMER_KEY] as ReturnType<typeof setInterval> | undefined;
    if (oldTimer) clearInterval(oldTimer);

    const checkMs = Math.min(CHECK_INTERVAL_MS, Math.max(2000, Math.floor(getIdleThresholdMs(env) / 3)));
    const timer = setInterval(() => {
      if (!lastCtx || !isTui || hibernating) return;
      const idleMs = getIdleThresholdMs(env);
      if (Date.now() - lastActivityAt < idleMs) return;
      void attemptHibernate(lastCtx, false).then((reason) => {
        if (reason) lastAutoBlock = reason;
      });
    }, checkMs);
    timer.unref();
    g[TIMER_KEY] = timer;
  });

  pi.on("agent_start", () => touch());
  pi.on("agent_settled", () => touch());
  pi.on("input", () => touch());

  pi.on("session_shutdown", () => {
    const t = g[TIMER_KEY] as ReturnType<typeof setInterval> | undefined;
    if (t) {
      clearInterval(t);
      delete g[TIMER_KEY];
    }
    const u = g[UNSUB_INPUT_KEY] as (() => void) | undefined;
    if (typeof u === "function") {
      u();
      delete g[UNSUB_INPUT_KEY];
    }
  });

  pi.registerCommand("hibernate", {
    description: "Hibernate this Pi pane (~1 MB RAM) until focused or keyed, or check status (/hibernate status)",
    handler: async (args, ctx) => {
      const sub = args.trim().toLowerCase();
      if (sub === "status") {
        const idleSec = Math.round((Date.now() - lastActivityAt) / 1000);
        const threshSec = Math.round(getIdleThresholdMs(env) / 1000);
        const activeJobs = getActiveShellJobCount();
        const paneInfo = await herdrRequest<{ pane?: { focused?: boolean; agent_status?: string } }>(
          "pane.get",
          { pane_id: paneId },
        );
        const sess = ctx.sessionManager.getSessionFile();
        const hasMsgs = ctx.sessionManager.getEntries().some((e) => e.type === "message");
        ctx.ui.notify(
          `hibernate: sup=${supervisorPid} pane=${paneId} idle=${idleSec}s/${threshSec}s tui=${isTui} touches=${inputTouches} block=${lastAutoBlock} jobs=${activeJobs} focused=${paneInfo?.pane?.focused} st=${paneInfo?.pane?.agent_status} sess=${Boolean(sess)} exists=${sess ? fs.existsSync(sess) : false} msgs=${hasMsgs}`,
          "info",
        );
        return;
      }
      const blockedReason = await attemptHibernate(ctx, true);
      if (blockedReason) {
        ctx.ui.notify(`Cannot hibernate right now: ${blockedReason}`, "warning");
      }
    },
  });
}
