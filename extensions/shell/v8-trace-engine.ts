// Dynamic Execution Cartography (`trace({ run, focus?, cwd? })` & `trace.diff(base, candidate)`).
// Zero-disk runtime cartographer for Node/TS (V8 `inspector.Session` `Profiler.startPreciseCoverage`)
// and Python 3.12+ (`sys.monitoring` with `sys.settrace` fallback), filtering strictly to workspace
// files, merging child-process coverage (e.g. `node --test`), and diffing execution spines/spikes.
import { spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { findActiveLabForSession } from "./lab-workspace.ts";
import { redactSecretsText, stripAnsiSgr } from "./secret-redactor.ts";

export interface TraceFunctionStat {
  name: string;
  startLine: number;
  endLine: number;
  count: number;
}

export interface TraceDeadRange {
  startLine: number;
  endLine: number;
  functionName?: string;
}

export interface TraceExecutedFile {
  path: string;
  totalCalls: number;
  functions: TraceFunctionStat[];
  deadRanges: TraceDeadRange[];
}

export interface TraceOptions {
  run: string;
  focus?: string;
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  runtime?: "auto" | "node" | "python";
  patch?: Record<string, string | null>;
  lab?: string;
  sessionId?: string;
}

export interface TraceResult {
  readonly __jeitoTraceResult: true;
  ok: boolean;
  exitCode: number;
  wallMs: number;
  runtime: "node" | "python";
  command: string;
  cwd: string;
  executedFiles: TraceExecutedFile[];
  spine: string[];
  focusMatches?: Array<{ path: string; name: string; startLine: number; endLine: number; count: number }>;
  stdoutPreview: string;
  error?: string;
}

export interface TraceDiffSpike {
  path: string;
  name: string;
  startLine: number;
  baseCount: number;
  candidateCount: number;
  ratio: number;
}

export interface TraceDiffFunctionDelta {
  path: string;
  name: string;
  startLine: number;
  baseCount: number;
  candidateCount: number;
}

export interface TraceDiffResult {
  ok: boolean;
  hasRegressions: boolean;
  spikeThreshold: number;
  base: { exitCode: number; wallMs: number; files: number; spine: string[] };
  candidate: { exitCode: number; wallMs: number; files: number; spine: string[] };
  hotSpikes: TraceDiffSpike[];
  newlyActivated: TraceDiffFunctionDelta[];
  newlyDead: TraceDiffFunctionDelta[];
  deadRangeDelta: Array<{ path: string; newlyDead: TraceDeadRange[]; newlyCovered: TraceDeadRange[] }>;
  regressions: string[];
  summary: string;
}

export function isTraceResult(val: unknown): val is TraceResult {
  return Boolean(val && typeof val === "object" && (val as Record<string, unknown>).__jeitoTraceResult === true);
}

const NODE_PRELOAD_SOURCE = String.raw`
import inspector from "node:inspector";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const outDir = process.env.JEITO_TRACE_DIR || "";
const rootRaw = process.env.JEITO_TRACE_ROOT || process.cwd();
let rootCanon = rootRaw;
try { rootCanon = fs.realpathSync(rootRaw); } catch {}
const rootNorm = rootCanon.replace(/\\/g, "/").replace(/\/+$/, "");

if (outDir) {
  const session = new inspector.Session();
  let flushed = false;
  try {
    session.connect();
    session.post("Profiler.enable");
    session.post("Profiler.startPreciseCoverage", { callCount: true, detailed: true });
  } catch {
    flushed = true;
  }

  const buildLineOffsets = (text) => {
    const offsets = [0];
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) === 10) offsets.push(i + 1);
    }
    return offsets;
  };

  const offsetToLine = (offsets, off) => {
    let lo = 0;
    let hi = offsets.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (offsets[mid] <= off) lo = mid + 1;
      else hi = mid - 1;
    }
    return Math.max(1, hi + 1);
  };

  const flush = () => {
    if (flushed) return;
    flushed = true;
    try {
      session.post("Profiler.takePreciseCoverage", (err, res) => {
        if (err || !res || !Array.isArray(res.result)) return;
        const files = [];
        for (const script of res.result) {
          const url = script.url || "";
          if (!url.startsWith("file://")) continue;
          let fsPath = "";
          try { fsPath = fileURLToPath(url); } catch { continue; }
          try { fsPath = fs.realpathSync(fsPath); } catch {}
          const norm = fsPath.replace(/\\/g, "/");
          if (!norm.startsWith(rootNorm + "/")) continue;
          if (norm.includes("/node_modules/") || norm.includes("/.git/")) continue;
          const relPath = norm.slice(rootNorm.length + 1);
          let src = "";
          try { src = fs.readFileSync(fsPath, "utf8"); } catch { continue; }
          const offsets = buildLineOffsets(src);
          const functions = [];
          const deadRanges = [];
          for (const fn of script.functions || []) {
            if (!Array.isArray(fn.ranges) || fn.ranges.length === 0) continue;
            const root = fn.ranges[0];
            const startLine = offsetToLine(offsets, root.startOffset);
            const endLine = offsetToLine(offsets, Math.max(root.startOffset, root.endOffset - 1));
            const rawName = (fn.functionName || "").trim();
            const isTopLevel = !rawName;
            if (rawName === "<instance_members_initializer>" || rawName === "<static_initializer>") continue;
            const name = isTopLevel ? "<module>" : rawName;
            if (!isTopLevel || (script.functions.length === 1)) {
              functions.push({ name, startLine, endLine, count: root.count });
            }
            if (root.count === 0 && !isTopLevel) {
              deadRanges.push({ startLine, endLine, functionName: name });
            } else if (root.count > 0) {
              for (let i = 1; i < fn.ranges.length; i++) {
                const sub = fn.ranges[i];
                if (sub.count === 0 && sub.endOffset > sub.startOffset) {
                  const sLine = offsetToLine(offsets, sub.startOffset);
                  const eLine = offsetToLine(offsets, Math.max(sub.startOffset, sub.endOffset - 1));
                  deadRanges.push({ startLine: sLine, endLine: eLine, functionName: name });
                }
              }
            }
          }
          if (functions.length > 0 || deadRanges.length > 0) {
            files.push({ path: relPath, functions, deadRanges });
          }
        }
        try {
          fs.mkdirSync(outDir, { recursive: true });
          const outFile = path.join(outDir, "node-" + process.pid + "-" + Math.random().toString(36).slice(2, 7) + ".json");
          fs.writeFileSync(outFile, JSON.stringify({ pid: process.pid, files }), "utf8");
        } catch {}
      });
    } catch {}
    try { session.disconnect(); } catch {}
  };

  process.on("beforeExit", flush);
  process.on("exit", flush);
}
`;

const PYTHON_SITECUSTOMIZE_SOURCE = String.raw`
import atexit
import ast
import json
import os
import sys

_OUT_DIR = os.environ.get("JEITO_TRACE_DIR", "")
_ROOT_RAW = os.environ.get("JEITO_TRACE_ROOT", os.getcwd())
_ROOT = os.path.realpath(_ROOT_RAW).replace("\\", "/").rstrip("/")

if _OUT_DIR:
    _fn_counts = {}
    _exec_lines = {}
    _code_meta = {}

    def _rel_if_workspace(filename):
        if not filename or filename.startswith("<"):
            return None
        try:
            rp = os.path.realpath(filename).replace("\\", "/")
        except Exception:
            return None
        if not rp.startswith(_ROOT + "/"):
            return None
        if "/site-packages/" in rp or "/.venv/" in rp or "/node_modules/" in rp:
            return None
        return rp[len(_ROOT) + 1:]

    if hasattr(sys, "monitoring"):
        _mon = sys.monitoring
        _tool_id = _mon.COVERAGE_ID
        try:
            _mon.use_tool_id(_tool_id, "jeito_trace")
            def _on_start(code, offset):
                rel = _rel_if_workspace(code.co_filename)
                if rel is None:
                    return _mon.DISABLE
                key = (rel, code.co_name, code.co_firstlineno)
                _fn_counts[key] = _fn_counts.get(key, 0) + 1
                _code_meta[key] = code.co_filename
                return None
            def _on_line(code, line_no):
                rel = _rel_if_workspace(code.co_filename)
                if rel is None:
                    return _mon.DISABLE
                s = _exec_lines.get(rel)
                if s is None:
                    s = set()
                    _exec_lines[rel] = s
                s.add(line_no)
                return None
            _mon.register_callback(_tool_id, _mon.events.PY_START, _on_start)
            _mon.register_callback(_tool_id, _mon.events.LINE, _on_line)
            _mon.set_events(_tool_id, _mon.events.PY_START | _mon.events.LINE)
        except Exception:
            pass
    else:
        def _trace_fn(frame, event, arg):
            rel = _rel_if_workspace(frame.f_code.co_filename)
            if rel is None:
                return None
            if event == "call":
                key = (rel, frame.f_code.co_name, frame.f_code.co_firstlineno)
                _fn_counts[key] = _fn_counts.get(key, 0) + 1
                _code_meta[key] = frame.f_code.co_filename
            elif event == "line":
                s = _exec_lines.get(rel)
                if s is None:
                    s = set()
                    _exec_lines[rel] = s
                s.add(frame.f_lineno)
            return _trace_fn
        sys.settrace(_trace_fn)

    def _flush_trace():
        if hasattr(sys, "monitoring"):
            try:
                sys.monitoring.set_events(sys.monitoring.COVERAGE_ID, 0)
                sys.monitoring.free_tool_id(sys.monitoring.COVERAGE_ID)
            except Exception:
                pass
        else:
            sys.settrace(None)
        by_file = {}
        for (rel, name, start_line), count in _fn_counts.items():
            by_file.setdefault(rel, {"functions": [], "deadRanges": [], "abs": _code_meta.get((rel, name, start_line))})
            by_file[rel]["functions"].append({"name": name, "startLine": start_line, "endLine": start_line, "count": count})
        files_out = []
        for rel, info in by_file.items():
            abs_p = info.get("abs")
            exec_set = _exec_lines.get(rel, set())
            fn_map = {(f["name"], f["startLine"]): f for f in info["functions"]}
            dead = []
            if abs_p and os.path.isfile(abs_p):
                try:
                    with open(abs_p, "r", encoding="utf-8") as fh:
                        tree = ast.parse(fh.read(), filename=abs_p)
                    for node in ast.walk(tree):
                        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                            end_l = getattr(node, "end_lineno", node.lineno) or node.lineno
                            key = (node.name, node.lineno)
                            if key in fn_map:
                                fn_map[key]["endLine"] = end_l
                                for child in ast.walk(node):
                                    ln = getattr(child, "lineno", None)
                                    if ln and ln > node.lineno and ln not in exec_set and isinstance(child, ast.stmt):
                                        el = getattr(child, "end_lineno", ln) or ln
                                        dead.append({"startLine": ln, "endLine": el, "functionName": node.name})
                            else:
                                info["functions"].append({"name": node.name, "startLine": node.lineno, "endLine": end_l, "count": 0})
                                dead.append({"startLine": node.lineno, "endLine": end_l, "functionName": node.name})
                except Exception:
                    pass
            files_out.append({"path": rel, "functions": info["functions"], "deadRanges": dead})
        try:
            os.makedirs(_OUT_DIR, exist_ok=True)
            out_path = os.path.join(_OUT_DIR, f"py-{os.getpid()}.json")
            with open(out_path, "w", encoding="utf-8") as fh:
                json.dump({"pid": os.getpid(), "files": files_out}, fh)
        except Exception:
            pass

    atexit.register(_flush_trace)
`;

function detectTraceRuntime(command: string, explicit?: "auto" | "node" | "python"): "node" | "python" {
  if (explicit === "node" || explicit === "python") return explicit;
  const trimmed = command.trim();
  if (/^(?:python3?|pytest|uv\s+run\s+(?:python|pytest)|poetry\s+run\s+(?:python|pytest))\b/i.test(trimmed)) {
    return "python";
  }
  return "node";
}

const SKIP_TRACE_TWIN_DIRS = new Set([
  ".git",
  ".runtime",
  ".pi",
  ".cache",
  "dist",
  "target",
  "coverage",
  ".venv",
  "__pycache__",
  ".next",
]);

export interface ShellGroupRunResult {
  ok: boolean;
  exitCode: number;
  wallMs: number;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  error?: string;
}

/**
 * Run `/bin/sh -lc <command>` in its own detached process group and terminate the
 * ENTIRE process group (`-pid`, SIGTERM -> 250ms SIGKILL) on timeout so child
 * processes are never orphaned.
 */
export function runShellWithGroupTimeout(opts: {
  command: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxOutputBytes?: number;
}): Promise<ShellGroupRunResult> {
  const maxBytes = opts.maxOutputBytes ?? 8 * 1024 * 1024;
  const startedAt = performance.now();
  return new Promise((resolveRun) => {
    let settled = false;
    let timedOut = false;
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let killGraceTimer: ReturnType<typeof setTimeout> | undefined;

    const child = spawn("/bin/sh", ["-lc", opts.command], {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const killProcessGroup = (sig: NodeJS.Signals) => {
      if (typeof child.pid === "number" && child.pid > 0) {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {}
      }
      try { child.kill(sig); } catch {}
    };

    const finish = (exitCode: number, errMsg?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killGraceTimer) clearTimeout(killGraceTimer);
      const wallMs = Math.round((performance.now() - startedAt) * 100) / 100;
      resolveRun({
        ok: !timedOut && !errMsg && exitCode === 0,
        exitCode,
        wallMs,
        timedOut,
        stdout,
        stderr,
        ...(errMsg ? { error: errMsg } : {}),
      });
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      killProcessGroup("SIGTERM");
      killGraceTimer = setTimeout(() => {
        killProcessGroup("SIGKILL");
      }, 250);
      killGraceTimer.unref?.();
    }, Math.max(50, opts.timeoutMs));
    timeoutTimer.unref?.();

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= maxBytes) return;
      const remaining = maxBytes - stdoutBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stdoutBytes += slice.length;
      stdout += slice.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes >= maxBytes) return;
      const remaining = maxBytes - stderrBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stderrBytes += slice.length;
      stderr += slice.toString("utf8");
    });
    child.on("error", (err) => {
      finish(1, err.message);
    });
    child.on("close", (code, sig) => {
      const exitCode = typeof code === "number" ? code : (timedOut ? 124 : (sig ? 128 : 1));
      finish(exitCode, timedOut ? `Command timed out after ${opts.timeoutMs}ms` : undefined);
    });
  });
}

/**
 * Safely write or delete an overlay entry inside `twinDir`:
 * - Enforces strict containment (`abs !== twinDir && abs.startsWith(twinDir + sep)`).
 * - Materializes any symlinked parent directory (e.g. `node_modules`) into a real directory
 *   with shallow sibling symlinks and unlinks symlinked leaf targets before writing,
 *   so temp twins NEVER write through a symlink into the real checkout!
 */
export function applySafeTwinOverlayEntry(
  twinDir: string,
  rel: string,
  content: string | null,
): boolean {
  const rootAbs = resolve(twinDir);
  const abs = resolve(rootAbs, rel);
  if (abs === rootAbs || !abs.startsWith(rootAbs + sep)) return false;
  const relInside = relative(rootAbs, abs);
  const segs = relInside.split(sep).filter(Boolean);
  if (segs.length === 0) return false;

  let cur = rootAbs;
  for (let i = 0; i < segs.length - 1; i++) {
    cur = join(cur, segs[i]!);
    let st: ReturnType<typeof lstatSync> | null = null;
    try {
      st = lstatSync(cur);
    } catch {
      st = null;
    }
    if (!st) {
      if (content === null) return true;
      mkdirSync(cur, { recursive: true });
      continue;
    }
    if (st.isSymbolicLink()) {
      let realTarget: string | null = null;
      try { realTarget = realpathSync(cur); } catch { realTarget = null; }
      unlinkSync(cur);
      mkdirSync(cur, { recursive: true });
      if (realTarget) {
        try {
          const entries = readdirSync(realTarget, { withFileTypes: true });
          for (const ent of entries) {
            const srcChild = join(realTarget, ent.name);
            const dstChild = join(cur, ent.name);
            try {
              symlinkSync(realpathSync(srcChild), dstChild, ent.isDirectory() ? "dir" : "file");
            } catch {}
          }
        } catch {}
      }
    } else if (!st.isDirectory()) {
      if (content === null) return true;
      unlinkSync(cur);
      mkdirSync(cur, { recursive: true });
    }
  }

  // If leaf target itself is a symlink (e.g. from shallow sibling copy above), unlink it first!
  try {
    if (lstatSync(abs).isSymbolicLink()) {
      unlinkSync(abs);
    }
  } catch {}

  if (content === null) {
    try { rmSync(abs, { force: true }); } catch {}
  } else {
    writeFileSync(abs, content, "utf8");
  }
  return true;
}

function materializeTraceTwin(srcCwd: string, patchOverlay: Record<string, string | null>): string {
  const twinDir = mkdtempSync(join(tmpdir(), "jeito-trace-twin-"));
  const copyDir = (fromDir: string, toDir: string, depth: number) => {
    if (depth > 8) return;
    mkdirSync(toDir, { recursive: true });
    let entries;
    try {
      entries = readdirSync(fromDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (SKIP_TRACE_TWIN_DIRS.has(ent.name)) continue;
      const srcPath = join(fromDir, ent.name);
      const dstPath = join(toDir, ent.name);
      if (ent.name === "node_modules") {
        try { symlinkSync(realpathSync(srcPath), dstPath, "dir"); } catch {}
        continue;
      }
      if (ent.isSymbolicLink()) {
        try {
          if (lstatSync(srcPath).isSymbolicLink()) symlinkSync(realpathSync(srcPath), dstPath);
        } catch {}
      } else if (ent.isDirectory()) {
        copyDir(srcPath, dstPath, depth + 1);
      } else if (ent.isFile()) {
        try { copyFileSync(srcPath, dstPath); } catch {}
      }
    }
  };
  copyDir(srcCwd, twinDir, 0);

  for (const [rel, content] of Object.entries(patchOverlay)) {
    applySafeTwinOverlayEntry(twinDir, rel, content);
  }
  return twinDir;
}

function mergeProcessCoverageFiles(outDir: string): TraceExecutedFile[] {
  if (!existsSync(outDir)) return [];
  const rawFiles = readdirSync(outDir).filter((f) => f.endsWith(".json"));
  if (rawFiles.length === 0) return [];

  const byFile = new Map<string, {
    fnMap: Map<string, TraceFunctionStat>;
    deadCounts: Map<string, { range: TraceDeadRange; seenInFiles: number }>;
    processCount: number;
  }>();

  for (const rf of rawFiles) {
    let parsed: { files?: Array<{ path: string; functions?: TraceFunctionStat[]; deadRanges?: TraceDeadRange[] }> };
    try {
      parsed = JSON.parse(readFileSync(join(outDir, rf), "utf8"));
    } catch {
      continue;
    }
    for (const fileEntry of parsed.files ?? []) {
      const p = String(fileEntry.path || "").trim();
      if (!p) continue;
      let acc = byFile.get(p);
      if (!acc) {
        acc = { fnMap: new Map(), deadCounts: new Map(), processCount: 0 };
        byFile.set(p, acc);
      }
      acc.processCount++;

      for (const fn of fileEntry.functions ?? []) {
        const key = `${fn.name}@${fn.startLine}:${fn.endLine}`;
        const prev = acc.fnMap.get(key);
        if (prev) {
          prev.count += Number(fn.count || 0);
        } else {
          acc.fnMap.set(key, {
            name: fn.name,
            startLine: Number(fn.startLine || 1),
            endLine: Number(fn.endLine || fn.startLine || 1),
            count: Number(fn.count || 0),
          });
        }
      }

      const seenDeadInThisProc = new Set<string>();
      for (const dr of fileEntry.deadRanges ?? []) {
        const dk = `${dr.startLine}:${dr.endLine}:${dr.functionName || ""}`;
        if (seenDeadInThisProc.has(dk)) continue;
        seenDeadInThisProc.add(dk);
        const prev = acc.deadCounts.get(dk);
        if (prev) prev.seenInFiles++;
        else acc.deadCounts.set(dk, { range: dr, seenInFiles: 1 });
      }
    }
  }

  const out: TraceExecutedFile[] = [];
  for (const [path, acc] of byFile.entries()) {
    const functions = [...acc.fnMap.values()].sort((a, b) => a.startLine - b.startLine || b.count - a.count);
    const deadRanges = [...acc.deadCounts.values()]
      .filter((d) => d.seenInFiles >= acc.processCount)
      .map((d) => d.range)
      .sort((a, b) => a.startLine - b.startLine);
    const totalCalls = functions.reduce((sum, f) => sum + f.count, 0);
    out.push({ path, totalCalls, functions, deadRanges });
  }
  out.sort((a, b) => b.totalCalls - a.totalCalls || a.path.localeCompare(b.path));
  return out;
}

export async function runTrace(
  runOrOpts: string | TraceOptions,
  extraOpts?: Partial<TraceOptions>,
): Promise<TraceResult> {
  const opts: TraceOptions = typeof runOrOpts === "string"
    ? { run: runOrOpts, ...(extraOpts ?? {}) }
    : { ...(runOrOpts ?? {}), ...(extraOpts ?? {}) };

  const command = String(opts.run ?? "").trim();
  if (!command) {
    throw new Error("trace({ run }) requires a non-empty command string");
  }

  let baseCwd = resolve(opts.cwd || process.cwd());
  if (opts.lab && opts.lab.trim()) {
    const labInst = findActiveLabForSession(baseCwd, opts.sessionId, opts.lab.trim());
    if (labInst && existsSync(labInst.labRoot)) {
      baseCwd = labInst.labRoot;
    }
  }

  let twinDir: string | null = null;
  const traceTmpDir = mkdtempSync(join(tmpdir(), "jeito-trace-run-"));
  const outDir = join(traceTmpDir, "out");
  mkdirSync(outDir, { recursive: true });

  try {
    if (opts.patch && Object.keys(opts.patch).length > 0) {
      twinDir = materializeTraceTwin(baseCwd, opts.patch);
    }
    const execCwd = twinDir || baseCwd;
    const runtime = detectTraceRuntime(command, opts.runtime);
    const timeoutMs = Math.max(500, Math.min(120_000, Math.floor(Number(opts.timeoutMs ?? 30_000) || 30_000)));

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...(opts.env ?? {}),
      JEITO_TRACE_DIR: outDir,
      JEITO_TRACE_ROOT: execCwd,
    };

    if (runtime === "node") {
      const preloadPath = join(traceTmpDir, "preload.mjs");
      writeFileSync(preloadPath, NODE_PRELOAD_SOURCE, "utf8");
      const preloadUrl = pathToFileURL(preloadPath).href;
      const existingNodeOpts = (env.NODE_OPTIONS || "").trim();
      env.NODE_OPTIONS = existingNodeOpts
        ? `${existingNodeOpts} --import=${preloadUrl}`
        : `--import=${preloadUrl}`;
    } else {
      const pyDir = join(traceTmpDir, "pypreload");
      mkdirSync(pyDir, { recursive: true });
      writeFileSync(join(pyDir, "sitecustomize.py"), PYTHON_SITECUSTOMIZE_SOURCE, "utf8");
      const existingPyPath = (env.PYTHONPATH || "").trim();
      env.PYTHONPATH = existingPyPath ? `${pyDir}${delimiter}${existingPyPath}` : pyDir;
    }

    const res = await runShellWithGroupTimeout({
      command,
      cwd: execCwd,
      env,
      timeoutMs,
      maxOutputBytes: 8 * 1024 * 1024,
    });
    const wallMs = res.wallMs;
    const exitCode = res.exitCode;
    const combinedOut = [res.stdout || "", res.stderr || ""].filter(Boolean).join("\n").trim();
    const stdoutPreview = stripAnsiSgr(redactSecretsText(combinedOut)).slice(-2000);

    const executedFiles = mergeProcessCoverageFiles(outDir);

    const allCalled = executedFiles.flatMap((f) =>
      f.functions
        .filter((fn) => fn.count > 0 && fn.name !== "<module>")
        .map((fn) => ({ path: f.path, ...fn })),
    );
    allCalled.sort((a, b) => b.count - a.count || a.path.localeCompare(b.path));
    const spine = allCalled.slice(0, 20).map((f) => `${f.path}::${f.name} (${f.count}×)`);

    let focusMatches: TraceResult["focusMatches"];
    if (typeof opts.focus === "string" && opts.focus.trim()) {
      const needle = opts.focus.trim().toLowerCase();
      focusMatches = executedFiles
        .flatMap((f) => f.functions.map((fn) => ({ path: f.path, ...fn })))
        .filter((item) =>
          item.name.toLowerCase().includes(needle)
          || item.path.toLowerCase().includes(needle)
          || `${item.path}:${item.startLine}`.toLowerCase().includes(needle),
        );
    }

    return {
      __jeitoTraceResult: true,
      ok: res.ok,
      exitCode,
      wallMs,
      runtime,
      command,
      cwd: baseCwd,
      executedFiles,
      spine,
      ...(focusMatches ? { focusMatches } : {}),
      stdoutPreview,
      ...(res.error ? { error: res.error } : {}),
    };
  } finally {
    try { rmSync(traceTmpDir, { recursive: true, force: true }); } catch {}
    if (twinDir) {
      try { rmSync(twinDir, { recursive: true, force: true }); } catch {}
    }
  }
}

export interface TraceDiffOptions {
  cwd?: string;
  focus?: string;
  spikeFactor?: number;
  timeoutMs?: number;
  sessionId?: string;
}

function indexTraceFunctions(traceRes: TraceResult): Map<string, { path: string; name: string; startLine: number; count: number }> {
  const map = new Map<string, { path: string; name: string; startLine: number; count: number }>();
  for (const file of traceRes.executedFiles) {
    for (const fn of file.functions) {
      if (fn.name === "<module>") continue;
      const key = `${file.path}::${fn.name}`;
      const existing = map.get(key);
      if (existing) {
        existing.count += fn.count;
      } else {
        map.set(key, { path: file.path, name: fn.name, startLine: fn.startLine, count: fn.count });
      }
    }
  }
  return map;
}

export async function runTraceDiff(
  baseInput: unknown,
  candidateInput: unknown,
  opts: TraceDiffOptions = {},
): Promise<TraceDiffResult> {
  const cwd = resolve(opts.cwd || process.cwd());
  const spikeThreshold = Math.max(1.5, Number(opts.spikeFactor ?? 3) || 3);

  const extractPatchMap = (v: unknown): Record<string, string | null> | undefined => {
    if (!v || typeof v !== "object") return undefined;
    const rec = v as Record<string, unknown>;
    if (typeof rec.exportStagedMap === "function") {
      return (rec.exportStagedMap as () => Record<string, string | null>)();
    }
    if (rec.patch && typeof rec.patch === "object") {
      if (typeof (rec.patch as any).exportStagedMap === "function") {
        return (rec.patch as any).exportStagedMap();
      }
      return rec.patch as Record<string, string | null>;
    }
    return undefined;
  };

  let baseTrace: TraceResult;
  let baseCommand = "";
  if (isTraceResult(baseInput)) {
    baseTrace = baseInput;
    baseCommand = baseTrace.command;
  } else if (typeof baseInput === "string") {
    baseCommand = baseInput;
    baseTrace = await runTrace({ run: baseInput, cwd, focus: opts.focus, timeoutMs: opts.timeoutMs, sessionId: opts.sessionId });
  } else if (baseInput && typeof baseInput === "object") {
    const rec = baseInput as TraceOptions;
    baseCommand = String(rec.run ?? "");
    baseTrace = await runTrace({ ...rec, cwd: rec.cwd || cwd, focus: rec.focus ?? opts.focus, timeoutMs: rec.timeoutMs ?? opts.timeoutMs, sessionId: rec.sessionId ?? opts.sessionId });
  } else {
    throw new TypeError("trace.diff(base, candidate) requires a command, options object, or TraceResult as base");
  }

  let candTrace: TraceResult;
  const candPatch = extractPatchMap(candidateInput);
  if (isTraceResult(candidateInput)) {
    candTrace = candidateInput;
  } else if (candPatch) {
    const candRun = (candidateInput && typeof candidateInput === "object" && typeof (candidateInput as any).run === "string")
      ? String((candidateInput as any).run)
      : baseCommand;
    candTrace = await runTrace({
      run: candRun,
      cwd,
      patch: candPatch,
      focus: opts.focus,
      timeoutMs: opts.timeoutMs,
      sessionId: opts.sessionId,
    });
  } else if (typeof candidateInput === "string") {
    const trimmed = candidateInput.trim();
    if (trimmed.startsWith("@lab") || !/\s/.test(trimmed)) {
      // Lab branch name (e.g. "@lab" or "exp-1")
      const labBranch = trimmed.replace(/^@lab:?/i, "") || "default";
      candTrace = await runTrace({
        run: baseCommand,
        cwd,
        lab: labBranch,
        focus: opts.focus,
        timeoutMs: opts.timeoutMs,
        sessionId: opts.sessionId,
      });
    } else {
      candTrace = await runTrace({ run: trimmed, cwd, focus: opts.focus, timeoutMs: opts.timeoutMs, sessionId: opts.sessionId });
    }
  } else if (candidateInput && typeof candidateInput === "object") {
    const rec = candidateInput as TraceOptions;
    candTrace = await runTrace({
      ...rec,
      run: rec.run || baseCommand,
      cwd: rec.cwd || cwd,
      focus: rec.focus ?? opts.focus,
      timeoutMs: rec.timeoutMs ?? opts.timeoutMs,
      sessionId: rec.sessionId ?? opts.sessionId,
    });
  } else {
    throw new TypeError("trace.diff(base, candidate) requires a Patch, lab name, command, or TraceResult as candidate");
  }

  const baseFns = indexTraceFunctions(baseTrace);
  const candFns = indexTraceFunctions(candTrace);
  const allKeys = new Set<string>([...baseFns.keys(), ...candFns.keys()]);

  const hotSpikes: TraceDiffSpike[] = [];
  const newlyActivated: TraceDiffFunctionDelta[] = [];
  const newlyDead: TraceDiffFunctionDelta[] = [];
  const regressions: string[] = [];

  if (baseTrace.exitCode === 0 && candTrace.exitCode !== 0) {
    regressions.push(`Exit code regressed: 0 -> ${candTrace.exitCode}`);
  }

  for (const key of allKeys) {
    const b = baseFns.get(key);
    const c = candFns.get(key);
    const baseCount = b?.count ?? 0;
    const candCount = c?.count ?? 0;
    const path = c?.path ?? b!.path;
    const name = c?.name ?? b!.name;
    const startLine = c?.startLine ?? b!.startLine;

    if (baseCount === 0 && candCount > 0) {
      newlyActivated.push({ path, name, startLine, baseCount, candidateCount: candCount });
      if (/fallback|retry|recover|catch|legacy/i.test(name)) {
        regressions.push(`Newly activated fallback path: ${path}::${name} (0× -> ${candCount}×)`);
      }
    } else if (baseCount > 0 && candCount === 0) {
      newlyDead.push({ path, name, startLine, baseCount, candidateCount: candCount });
    } else if (baseCount > 0 && candCount >= Math.max(3, Math.ceil(baseCount * spikeThreshold))) {
      const ratio = Math.round((candCount / baseCount) * 100) / 100;
      hotSpikes.push({ path, name, startLine, baseCount, candidateCount: candCount, ratio });
      regressions.push(`Call-count spike: ${path}::${name} ${baseCount}× -> ${candCount}× (${ratio}×)`);
    }
  }

  hotSpikes.sort((a, b) => b.ratio - a.ratio || b.candidateCount - a.candidateCount);

  // Dead-range diff per file
  const baseDeadByFile = new Map(baseTrace.executedFiles.map((f) => [f.path, f.deadRanges]));
  const candDeadByFile = new Map(candTrace.executedFiles.map((f) => [f.path, f.deadRanges]));
  const allPaths = new Set([...baseDeadByFile.keys(), ...candDeadByFile.keys()]);
  const deadRangeDelta: TraceDiffResult["deadRangeDelta"] = [];
  for (const p of allPaths) {
    const bDead = baseDeadByFile.get(p) ?? [];
    const cDead = candDeadByFile.get(p) ?? [];
    const bSet = new Set(bDead.map((d) => `${d.startLine}:${d.endLine}`));
    const cSet = new Set(cDead.map((d) => `${d.startLine}:${d.endLine}`));
    const addedDead = cDead.filter((d) => !bSet.has(`${d.startLine}:${d.endLine}`));
    const removedDead = bDead.filter((d) => !cSet.has(`${d.startLine}:${d.endLine}`));
    if (addedDead.length > 0 || removedDead.length > 0) {
      deadRangeDelta.push({ path: p, newlyDead: addedDead, newlyCovered: removedDead });
    }
  }

  const hasRegressions = regressions.length > 0;
  const summary = hasRegressions
    ? `[trace.diff REGRESSIONS (${regressions.length})] ${regressions.slice(0, 3).join("; ")}`
    : `[trace.diff CLEAN] spikes=0 · newlyActivated=${newlyActivated.length} · newlyDead=${newlyDead.length}`;

  return {
    ok: candTrace.ok && !hasRegressions,
    hasRegressions,
    spikeThreshold,
    base: {
      exitCode: baseTrace.exitCode,
      wallMs: baseTrace.wallMs,
      files: baseTrace.executedFiles.length,
      spine: baseTrace.spine,
    },
    candidate: {
      exitCode: candTrace.exitCode,
      wallMs: candTrace.wallMs,
      files: candTrace.executedFiles.length,
      spine: candTrace.spine,
    },
    hotSpikes,
    newlyActivated,
    newlyDead,
    deadRangeDelta,
    regressions,
    summary,
  };
}
