// Ephemeral Unix `os.fork()` Python `pytest` Zygote for `<500ms` multi-mutant execution.
// Pre-imports ONLY stdlib + `pytest` in a clean parent process (NEVER importing any
// workspace SUT module!), then forks a fresh OS child per mutant world (`os.chdir(world)`,
// `sys.path[0] = world`, editable-install path rewrite, Seatbelt write containment,
// `pytest.main(args)`, `os._exit(code)`).
// Guarantees 100% OS-level memory/env/`sys.modules` isolation across every mutant!

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, openSync, readSync, closeSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";

import { canonicalExistingPath } from "./path-resolve.ts";
import { worldsBaseDir } from "./world-sandbox.ts";

export interface ParsedPytestCommand {
  pythonBin: string;
  pytestArgs: string[];
}

export interface PytestZygoteRunResult {
  exitCode: number | null;
  timedOut: boolean;
  output: string;
  elapsedMs: number;
}

const SHELL_META_RE = /[;&|><`\n\r]|\$\(/;

function splitShellTokens(command: string): string[] | null {
  const tokens: string[] = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else cur += ch;
      continue;
    }
    if (inDouble) {
      if (ch === '"') inDouble = false;
      else if (ch === "\\") escaped = true;
      else cur += ch;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (inSingle || inDouble || escaped) return null;
  if (cur.length > 0) tokens.push(cur);
  return tokens;
}

function findExecutableInPath(name: string, envPath = process.env.PATH ?? ""): string | undefined {
  for (const dir of envPath.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      const st = statSync(candidate);
      if (st.isFile() && (st.mode & 0o111) !== 0) return candidate;
    } catch {}
  }
  return undefined;
}

function readShebangPython(scriptPath: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(scriptPath, "r");
    const buf = Buffer.alloc(512);
    const n = readSync(fd, buf, 0, buf.length, 0);
    if (n <= 2) return undefined;
    const firstLine = buf.subarray(0, n).toString("utf8").split(/\r?\n/)[0] ?? "";
    if (!firstLine.startsWith("#!")) return undefined;
    const rest = firstLine.slice(2).trim();
    if (!rest) return undefined;
    // Handle `#!/usr/bin/env python3` and `#!/abs/path/to/python3`
    const parts = rest.split(/\s+/);
    if (parts[0] === "/usr/bin/env" || parts[0] === "/bin/env") {
      const prog = parts[1] === "-S" ? parts[2] : parts[1];
      if (!prog) return undefined;
      return isAbsolute(prog) ? prog : findExecutableInPath(prog) ?? prog;
    }
    // Handle quoted paths or plain path (avoid splitting paths with spaces if full string exists)
    if (existsSync(rest)) return rest;
    if (parts[0] && existsSync(parts[0])) return parts[0];
    return parts[0];
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

function resolveExecutable(raw: string, cwd: string): string | undefined {
  if (raw.includes("/") || raw.includes("\\")) {
    const abs = isAbsolute(raw) ? raw : resolve(cwd, raw);
    if (existsSync(abs)) return abs;
    return undefined;
  }
  return findExecutableInPath(raw);
}

/**
 * Parse a direct `pytest` or `python -m pytest` command into `{ pythonBin, pytestArgs }`.
 * Returns `null` on Windows (no `os.fork`), compound shell commands, or non-pytest commands.
 */
export function parsePytestCommand(command: string, cwd: string): ParsedPytestCommand | null {
  if (process.platform === "win32") return null;
  const trimmed = String(command ?? "").trim();
  if (!trimmed || SHELL_META_RE.test(trimmed)) return null;
  const tokens = splitShellTokens(trimmed);
  if (!tokens || tokens.length === 0) return null;

  const head = tokens[0]!;
  const headBase = basename(head).toLowerCase();

  // Form 1: `<python> -m pytest [args...]`
  if (/^python(?:\d+(?:\.\d+)*)?$/.test(headBase) && tokens[1] === "-m" && tokens[2] === "pytest") {
    const resolved = resolveExecutable(head, cwd);
    if (!resolved) return null;
    return { pythonBin: resolved, pytestArgs: tokens.slice(3) };
  }

  // Form 2: `[path/to/]pytest [args...]`
  if (headBase === "pytest" || headBase === "py.test") {
    const pytestBin = resolveExecutable(head, cwd);
    if (!pytestBin) return null;
    const fromShebang = readShebangPython(pytestBin);
    if (fromShebang) {
      return { pythonBin: fromShebang, pytestArgs: tokens.slice(1) };
    }
    const siblingPy3 = join(dirname(pytestBin), "python3");
    if (existsSync(siblingPy3)) return { pythonBin: siblingPy3, pytestArgs: tokens.slice(1) };
    const siblingPy = join(dirname(pytestBin), "python");
    if (existsSync(siblingPy)) return { pythonBin: siblingPy, pytestArgs: tokens.slice(1) };
  }

  return null;
}

function escapeSbplString(raw: string): string {
  return raw.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function buildZygoteDarwinSandboxProfile(sourceRoot: string, worldsRoot: string): string {
  let srcReal = sourceRoot;
  try { srcReal = realpathSync.native(sourceRoot); } catch {}
  let worldsReal = worldsRoot;
  try { worldsReal = realpathSync.native(worldsRoot); } catch {}
  const lines = [
    "(version 1)",
    "(allow default)",
    "(deny network*)",
    "(deny file-write*)",
    "(allow file-write*",
    '  (subpath "/private/tmp")',
    '  (subpath "/tmp")',
    '  (subpath "/private/var/folders")',
    '  (subpath "/dev"))',
  ];
  if (srcReal && srcReal !== worldsReal) {
    lines.push("(deny file-write*", `  (subpath "${escapeSbplString(srcReal)}"))`);
  }
  lines.push("(allow file-write*", `  (subpath "${escapeSbplString(worldsReal)}"))`);
  return lines.join("\n");
}

const ZYGOTE_PYTHON_SCRIPT = String.raw`
import importlib
import json
import os
import select
import signal
import sys
import time
import traceback

# Save control stdout on a private fd and silence parent fd 1 so pytest import
# noise can never corrupt the JSONL protocol.
_ctrl_fd = os.dup(1)
_ctrl_out = os.fdopen(_ctrl_fd, "w", encoding="utf-8", buffering=1)
_devnull_fd = os.open(os.devnull, os.O_WRONLY)
os.dup2(_devnull_fd, 1)
os.close(_devnull_fd)
# Never allow the parent zygote to import workspace SUT modules!
_orig_cwd = os.getcwd()
sys.path = [p for p in sys.path if p not in ("", ".", _orig_cwd)]

try:
    import pytest
    # Pre-load built-in pytest plugins in the clean parent (cwd=/tmp, zero SUT modules!)
    # so every os.fork() child starts with all ~35 _pytest.* modules warm in CoW RAM.
    from _pytest.config import get_config as _get_pytest_config
    _get_pytest_config()
except BaseException as exc:
    _ctrl_out.write(json.dumps({"ready": False, "error": f"{type(exc).__name__}: {exc}"}) + "\n")
    _ctrl_out.flush()
    os._exit(2)

def _rewrite_editable_paths(src_root, world_root):
    if not src_root or not world_root:
        return
    src_r = os.path.realpath(src_root)
    wld_r = os.path.realpath(world_root)
    prefixes = sorted(set([src_root, src_r]), key=len, reverse=True)

    def _rw(p):
        if not isinstance(p, str):
            return p
        p_strip = p.rstrip(os.sep) if len(p) > 1 else p
        for pre in prefixes:
            if p == pre or p_strip == pre:
                return wld_r
            if p.startswith(pre + os.sep):
                return wld_r + p[len(pre):]
        return p

    sys.path[:] = [_rw(p) for p in sys.path]
    if wld_r not in sys.path[:1]:
        sys.path.insert(0, wld_r)

    _DICT_ATTRS = ("MAPPING", "_mapping", "FILES", "_files", "NAMESPACES", "_namespaces")
    _PATH_ATTRS = ("_path", "path", "_root", "root", "PATHS", "ROOTS")
    for finder in list(sys.meta_path):
        mod = sys.modules.get(getattr(finder, "__module__", ""))
        for obj in (finder, mod):
            if obj is None:
                continue
            d = getattr(obj, "__dict__", None)
            if not isinstance(d, dict):
                continue
            for attr in _DICT_ATTRS:
                val = d.get(attr)
                if isinstance(val, dict):
                    for k, v in list(val.items()):
                        if isinstance(v, str):
                            val[k] = _rw(v)
            for attr in _PATH_ATTRS:
                val = d.get(attr)
                if isinstance(val, str):
                    try:
                        d[attr] = _rw(val)
                    except Exception:
                        pass
                elif isinstance(val, list):
                    for i, v in enumerate(val):
                        if isinstance(v, str):
                            val[i] = _rw(v)

def _run_forked(req):
    req_id = req["id"]
    world_cwd = req["cwd"]
    src_root = req.get("srcRoot", "")
    args = list(req.get("args") or [])
    timeout_s = max(0.15, float(req.get("timeoutMs", 4000)) / 1000.0)

    r_fd, w_fd = os.pipe()
    pid = os.fork()
    if pid == 0:
        try:
            os.close(r_fd)
            try:
                os.close(_ctrl_fd)
            except Exception:
                pass
            try:
                os.setsid()
            except Exception:
                pass
            devnull_fd = os.open(os.devnull, os.O_RDONLY)
            os.dup2(devnull_fd, 0)
            os.close(devnull_fd)
            try:
                sys.stdin = open(os.devnull, "r", encoding="utf-8")
            except Exception:
                pass
            os.dup2(w_fd, 1)
            os.dup2(w_fd, 2)
            os.close(w_fd)
            os.chdir(world_cwd)
            os.environ["JEITO_WORLD_ROOT"] = world_cwd
            if src_root:
                os.environ["JEITO_WORLD_SRC_ROOT"] = src_root
            os.environ["PYTHONDONTWRITEBYTECODE"] = "1"
            _rewrite_editable_paths(src_root, world_cwd)
            importlib.invalidate_caches()
            eff_args = []
            has_rootdir = any(a == "--rootdir" or a.startswith("--rootdir=") for a in args)
            has_cache_opt = any(
                "cache_dir=" in a or a in ("--lf", "--last-failed", "--ff", "--failed-first", "--cache-show", "--cache-clear")
                for a in args
            )
            if not has_rootdir:
                eff_args.append(f"--rootdir={world_cwd}")
            if not has_cache_opt:
                eff_args.extend(["-p", "no:cacheprovider"])
            else:
                cache_dir = os.path.join(world_cwd, ".jeito-cache", "pytest")
                os.makedirs(cache_dir, exist_ok=True)
                if not any("cache_dir=" in a for a in args):
                    eff_args.extend(["-o", f"cache_dir={cache_dir}"])
            eff_args.extend(args)
            try:
                code = int(pytest.main(eff_args))
            except SystemExit as e:
                code = e.code if isinstance(e.code, int) else (0 if e.code is None else 1)
            except BaseException:
                traceback.print_exc()
                code = 2
            try:
                sys.stdout.flush()
                sys.stderr.flush()
            except Exception:
                pass
            os._exit(code)
        except BaseException:
            try:
                traceback.print_exc()
            except Exception:
                pass
            os._exit(2)

    os.close(w_fd)
    deadline = time.monotonic() + timeout_s
    chunks = []
    captured = 0
    max_capture = 131072
    timed_out = False

    try:
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                timed_out = True
                break
            ready, _, _ = select.select([r_fd], [], [], min(0.05, remaining))
            if ready:
                data = os.read(r_fd, 8192)
                if not data:
                    break
                if captured < max_capture:
                    take = data[: max_capture - captured]
                    chunks.append(take)
                    captured += len(take)
            else:
                done_pid, done_status = os.waitpid(pid, os.WNOHANG)
                if done_pid == pid:
                    # Drain any remaining buffered bytes after child exit
                    while True:
                        r2, _, _ = select.select([r_fd], [], [], 0.01)
                        if not r2:
                            break
                        data = os.read(r_fd, 8192)
                        if not data:
                            break
                        if captured < max_capture:
                            take = data[: max_capture - captured]
                            chunks.append(take)
                            captured += len(take)
                    try:
                        os.killpg(pid, signal.SIGKILL)
                    except Exception:
                        pass
                    exit_code = os.waitstatus_to_exitcode(done_status) if hasattr(os, "waitstatus_to_exitcode") else (
                        os.WEXITSTATUS(done_status) if os.WIFEXITED(done_status) else 1
                    )
                    output = b"".join(chunks).decode("utf-8", errors="replace")
                    return {"id": req_id, "exitCode": exit_code, "timedOut": False, "output": output}
    finally:
        try:
            os.close(r_fd)
        except Exception:
            pass

    if timed_out:
        try:
            os.killpg(pid, signal.SIGKILL)
        except Exception:
            try:
                os.kill(pid, signal.SIGKILL)
            except Exception:
                pass
        try:
            os.waitpid(pid, 0)
        except Exception:
            pass
        output = b"".join(chunks).decode("utf-8", errors="replace")
        return {"id": req_id, "exitCode": None, "timedOut": True, "output": output}

    _, status = os.waitpid(pid, 0)
    try:
        os.killpg(pid, signal.SIGKILL)
    except Exception:
        pass
    exit_code = os.waitstatus_to_exitcode(status) if hasattr(os, "waitstatus_to_exitcode") else (
        os.WEXITSTATUS(status) if os.WIFEXITED(status) else 1
    )
    output = b"".join(chunks).decode("utf-8", errors="replace")
    return {"id": req_id, "exitCode": exit_code, "timedOut": False, "output": output}

_ctrl_out.write(json.dumps({"ready": True}) + "\n")
_ctrl_out.flush()

for raw_line in sys.stdin:
    line = raw_line.strip()
    if not line:
        continue
    try:
        req = json.loads(line)
    except Exception:
        continue
    if req.get("cmd") == "shutdown":
        break
    res = _run_forked(req)
    _ctrl_out.write(json.dumps(res) + "\n")
    _ctrl_out.flush()
`;

interface PendingRequest {
  resolve: (res: PytestZygoteRunResult) => void;
  reject: (err: Error) => void;
  started: number;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Ephemeral `os.fork()` pytest worker scoped to a single `runDiffMutants` invocation.
 * Always call `close()` in `finally` to reap the daemon cleanly.
 */
export class PytestZygote {
  private readonly child: ChildProcess;
  private readonly sourceRoot: string;
  private closed = false;
  private nextId = 1;
  private stdoutBuf = "";
  private readonly pending = new Map<number, PendingRequest>();
  private queue: Promise<void> = Promise.resolve();

  private constructor(child: ChildProcess, sourceRoot: string) {
    this.child = child;
    this.sourceRoot = sourceRoot;
    this.child.stdout?.on("data", (chunk: Buffer) => {
      this.stdoutBuf += chunk.toString("utf8");
      this.drainLines();
    });
    this.child.on("exit", () => {
      this.closed = true;
      for (const [, p] of this.pending) {
        if (p.timer) clearTimeout(p.timer);
        p.reject(new Error("pytest zygote exited unexpectedly"));
      }
      this.pending.clear();
    });
  }

  private drainLines(): void {
    while (true) {
      const nl = this.stdoutBuf.indexOf("\n");
      if (nl < 0) break;
      const line = this.stdoutBuf.slice(0, nl).trim();
      this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
      if (!line) continue;
      let msg: any;
      try { msg = JSON.parse(line); } catch { continue; }
      const id = typeof msg?.id === "number" ? msg.id : undefined;
      if (id === undefined) continue;
      const req = this.pending.get(id);
      if (!req) continue;
      this.pending.delete(id);
      if (req.timer) clearTimeout(req.timer);
      req.resolve({
        exitCode: typeof msg.exitCode === "number" ? msg.exitCode : null,
        timedOut: Boolean(msg.timedOut),
        output: typeof msg.output === "string" ? msg.output : "",
        elapsedMs: Number((performance.now() - req.started).toFixed(2)),
      });
    }
  }

  static async start(opts: {
    pythonBin: string;
    sourceRoot: string;
    startupTimeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<PytestZygote | null> {
    if (process.platform === "win32") return null;
    if (opts.signal?.aborted) return null;

    const canonSrc = (() => {
      try { return canonicalExistingPath(opts.sourceRoot); } catch { return resolve(opts.sourceRoot); }
    })();
    const worldsBase = worldsBaseDir();
    const startupTimeoutMs = Math.max(500, Math.min(8_000, Math.trunc(opts.startupTimeoutMs ?? 3_500)));

    const env: Record<string, string | undefined> = {
      ...process.env,
      PYTHONDONTWRITEBYTECODE: "1",
      PYTHONUNBUFFERED: "1",
      NO_NETWORK: "1",
      JEITO_WORLD_SANDBOX: "1",
      HTTP_PROXY: "http://127.0.0.1:0",
      HTTPS_PROXY: "http://127.0.0.1:0",
      ALL_PROXY: "http://127.0.0.1:0",
      http_proxy: "http://127.0.0.1:0",
      https_proxy: "http://127.0.0.1:0",
      NO_PROXY: "",
    };
    delete env.PYTHONPATH;

    const useSeatbelt = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
    const spawnCmd = useSeatbelt ? "/usr/bin/sandbox-exec" : opts.pythonBin;
    const spawnArgs = useSeatbelt
      ? ["-p", buildZygoteDarwinSandboxProfile(canonSrc, worldsBase), opts.pythonBin, "-u", "-c", ZYGOTE_PYTHON_SCRIPT]
      : ["-u", "-c", ZYGOTE_PYTHON_SCRIPT];

    let child: ChildProcess;
    try {
      child = spawn(spawnCmd, spawnArgs, {
        cwd: tmpdir(),
        env: env as NodeJS.ProcessEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch {
      return null;
    }

    const ready = await new Promise<boolean>((resolveReady) => {
      let buf = "";
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
        child.stdout?.removeListener("data", onData);
        child.removeListener("exit", onExit);
        child.removeListener("error", onError);
        resolveReady(ok);
      };
      const onAbort = () => finish(false);
      const onExit = () => finish(false);
      const onError = () => finish(false);
      const onData = (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl < 0) return;
        const line = buf.slice(0, nl).trim();
        try {
          const parsed = JSON.parse(line);
          finish(parsed?.ready === true);
        } catch {
          finish(false);
        }
      };
      const timer = setTimeout(() => finish(false), startupTimeoutMs);
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      child.stdout?.on("data", onData);
      child.once("exit", onExit);
      child.once("error", onError);
    });

    if (!ready) {
      try { child.kill("SIGKILL"); } catch {}
      return null;
    }

    const zygote = new PytestZygote(child, canonSrc);
    if (opts.signal) {
      opts.signal.addEventListener("abort", () => zygote.close(), { once: true });
    }
    return zygote;
  }

  run(opts: {
    worldPath: string;
    args: string[];
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<PytestZygoteRunResult> {
    const execOne = (): Promise<PytestZygoteRunResult> => {
      if (this.closed || opts.signal?.aborted) {
        return Promise.reject(new Error("pytest zygote is closed or aborted"));
      }
      const id = this.nextId++;
      const started = performance.now();
      const timeoutMs = Math.max(150, Math.trunc(opts.timeoutMs));
      let worldReal = opts.worldPath;
      try { worldReal = realpathSync.native(resolve(opts.worldPath)); } catch {}

      return new Promise<PytestZygoteRunResult>((resolveReq, rejectReq) => {
        const timer = setTimeout(() => {
          const pending = this.pending.get(id);
          if (!pending) return;
          this.pending.delete(id);
          // Hard fallback if Python parent wedged
          this.close();
          resolveReq({
            exitCode: null,
            timedOut: true,
            output: "",
            elapsedMs: Number((performance.now() - started).toFixed(2)),
          });
        }, timeoutMs + 500);

        this.pending.set(id, { resolve: resolveReq, reject: rejectReq, started, timer });
        const payload = JSON.stringify({
          id,
          cwd: worldReal,
          srcRoot: this.sourceRoot,
          args: opts.args,
          timeoutMs,
        }) + "\n";
        try {
          this.child.stdin?.write(payload);
        } catch (err) {
          this.pending.delete(id);
          clearTimeout(timer);
          rejectReq(err instanceof Error ? err : new Error(String(err)));
        }
      });
    };

    // Serialize fork requests on this single zygote so stdout/waitpid remain race-free
    const chained = this.queue.then(execOne, execOne);
    this.queue = chained.then(() => undefined, () => undefined);
    return chained;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.child.stdin?.write('{"cmd":"shutdown"}\n');
      this.child.stdin?.end();
    } catch {}
    const child = this.child;
    const killTimer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
    }, 100);
    killTimer.unref?.();
    child.once("exit", () => clearTimeout(killTimer));
  }
}
