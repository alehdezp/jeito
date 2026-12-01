import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";

export interface ProcessResult {
  ok: boolean; ms: number; stdout: string; stderr: string; code?: number | string;
  outputTruncated?: boolean;
  /** Acquisition ended before complete stdout was established (including timeout). */
  outputIncomplete?: boolean;
  /** False means pipe ownership could not be established; do not delete child-owned files. */
  cleanupComplete?: boolean;
}
export interface ProcessOptions { env?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal; maxOutputBytes?: number }

/** Bounded capture shared by webclaw and yt-dlp. No provider or retry policy lives here. */
export async function runOwnedProcess(command: string, args: string[], opts: ProcessOptions = {}): Promise<ProcessResult> {
  const started = Date.now();
  const maxBytes = Math.max(1, opts.maxOutputBytes ?? 50 * 1024 * 1024);
  if (opts.signal?.aborted) return { ok: false, ms: 0, stdout: "", stderr: "request aborted", code: "ABORT_ERR", outputIncomplete: true, cleanupComplete: true };
  if (process.platform === "win32") return { ok: false, ms: 0, stdout: "", stderr: "Owned subprocesses require POSIX process groups on this implementation", code: "UNSUPPORTED_PLATFORM", cleanupComplete: true };
  return new Promise(resolve => {
    const supervisor = fork(fileURLToPath(new URL("./process-supervisor.mjs", import.meta.url)), [], {
      detached: true, execArgv: [], env: { ...process.env, ...opts.env }, stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    const chunks: Buffer[] = [];
    let stderr = "";
    let captured = 0;
    let failure: string | undefined;
    let reported: { code?: number | string; error?: string; outputIncomplete?: boolean } | undefined;
    let truncated = false;
    let settled = false;
    let pipeDeadline: ReturnType<typeof setTimeout> | undefined;
    let stopDeadline: ReturnType<typeof setTimeout> | undefined;
    const finish = (cleanupComplete: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearTimeout(pipeDeadline);
      clearTimeout(stopDeadline);
      opts.signal?.removeEventListener("abort", onAbort);
      supervisor.stdout?.destroy();
      supervisor.stderr?.destroy();
      const incomplete = Boolean(failure || reported?.outputIncomplete || !cleanupComplete);
      const code = failure ?? (incomplete && reported?.code === 0 ? "INCOMPLETE_OUTPUT" : reported?.code) ?? "SUPERVISOR_EXIT";
      resolve({ ok: code === 0, ms: Date.now() - started, stdout: Buffer.concat(chunks).toString("utf8"), stderr: stderr || reported?.error || "", code, outputIncomplete: incomplete, cleanupComplete, ...(truncated ? { outputTruncated: true } : {}) });
    };
    const stop = (code: string) => {
      if (failure !== undefined || settled) return;
      failure = code;
      stderr = code === "ABORT_ERR" ? `${command} request aborted` : code === "ETIMEDOUT" ? `${command} request timed out` : `${command} output exceeded ${maxBytes} bytes`;
      if (supervisor.connected) supervisor.send({ kind: "stop" }, error => { if (error) supervisor.kill("SIGTERM"); });
      else supervisor.kill("SIGTERM");
      // The supervisor normally exits in <=250ms. If it cannot service its own
      // lifecycle, bound the caller and explicitly decline cleanup ownership.
      stopDeadline = setTimeout(() => { supervisor.kill("SIGKILL"); finish(false); }, 2000);
    };
    const onAbort = () => stop("ABORT_ERR");
    const timeout = setTimeout(() => stop("ETIMEDOUT"), opts.timeoutMs ?? 90_000);
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const receive = (data: Buffer, errorStream: boolean) => {
      if (failure !== undefined || settled) return;
      const keep = Math.min(data.length, Math.max(0, maxBytes - captured));
      if (keep) {
        if (errorStream) stderr = (stderr + data.subarray(0, Math.min(keep, 600)).toString("utf8")).slice(0, 600);
        else chunks.push(data.subarray(0, keep));
        captured += keep;
      }
      if (keep < data.length) { truncated = true; stop("ERR_CHILD_PROCESS_STDIO_MAXBUFFER"); }
    };
    supervisor.stdout!.on("data", data => receive(data, false));
    supervisor.stderr!.on("data", data => receive(data, true));
    supervisor.on("message", message => {
      if (message && typeof message === "object" && "kind" in message && message.kind === "terminal") reported = message as typeof reported;
    });
    supervisor.on("error", error => { reported = { code: (error as NodeJS.ErrnoException).code ?? "SPAWN_ERROR", error: error.message }; });
    supervisor.on("exit", () => {
      if (settled) return;
      // Owned descendants die with the supervisor's group. Escaped processes may
      // retain inherited pipes; dispose them without waiting indefinitely.
      pipeDeadline = setTimeout(() => finish(false), 100);
    });
    supervisor.on("close", () => finish(reported !== undefined));
    supervisor.send({ kind: "start", command, args }, error => { if (error) stop("SPAWN_ERROR"); });
    if (opts.signal?.aborted) onAbort();
  });
}
