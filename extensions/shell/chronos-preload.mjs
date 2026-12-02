// 3-Plane Node 24 Chronos Concurrency, Main-Thread Freeze & Cross-Process TOCTOU Preload.
// Loaded via NODE_OPTIONS="--import file:///.../chronos-preload.mjs" so spawned child PIDs
// inherit instrumentation automatically with zero V8 fork.
//
// Plane A: Out-of-band worker_threads.Worker heartbeat + external loopback HTTP/TCP probe
//          (catches DatabaseSync / StatementSync / fs.*Sync main-thread freezes while serving).
// Plane B: Cross-process POSIX O_APPEND (<= PIPE_BUF) write-set ledger + seeded TOCTOU amplifier.
// Plane C: Seeded Burckhardt PCT (d=3) async callback priority scheduler with wall-clock escape.

import { createRequire } from "node:module";
import * as nodeModule from "node:module";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { isMainThread, Worker } from "node:worker_threads";

const ACTIVE = process.env.JEITO_CHRONOS_ACTIVE === "1";
const IS_INTERNAL_WORKER = process.env.JEITO_CHRONOS_INTERNAL_WORKER === "1";

const IS_PKG_MANAGER_CLI =
  /(?:^|[\\/])(?:npm-cli\.js|npx-cli\.js|pnpm\.cjs|yarn(?:\.js)?|corepack(?:\.c?js)?)(?:$|\?)/.test(
    String(process.argv[1] || ""),
  );

if (ACTIVE && isMainThread && !IS_INTERNAL_WORKER && !IS_PKG_MANAGER_CLI && !globalThis.__jeitoChronosInstalled) {
  globalThis.__jeitoChronosInstalled = true;

  const require = createRequire(import.meta.url);
  const fs = require("node:fs");
  const fsp = require("node:fs/promises");
  const net = require("node:net");
  const os = require("node:os");

  let sqliteMod = null;
  try {
    sqliteMod = require("node:sqlite");
  } catch {
    sqliteMod = null;
  }

  // Capture raw unwrapped primitives BEFORE any patching so Chronos never recurses.
  const origOpenSync = fs.openSync.bind(fs);
  const origWriteSync = fs.writeSync.bind(fs);
  const origCloseSync = fs.closeSync.bind(fs);
  const origRealpathSync = fs.realpathSync.bind(fs);
  const origReadFileSync = fs.readFileSync.bind(fs);
  const origExistsSync = fs.existsSync.bind(fs);
  const origLstatSync = fs.lstatSync.bind(fs);
  const origWriteFileSync = fs.writeFileSync.bind(fs);
  const origAppendFileSync = fs.appendFileSync.bind(fs);
  const origRenameSync = fs.renameSync.bind(fs);
  const origUnlinkSync = fs.unlinkSync.bind(fs);
  const origMkdirSync = fs.mkdirSync.bind(fs);
  const origRmSync = typeof fs.rmSync === "function" ? fs.rmSync.bind(fs) : null;
  const origFspReadFile = fsp.readFile.bind(fsp);
  const origFspWriteFile = fsp.writeFile.bind(fsp);
  const origFspAppendFile = fsp.appendFile.bind(fsp);
  const origFspRename = fsp.rename.bind(fsp);
  const origFspUnlink = fsp.unlink.bind(fsp);
  const origFspMkdir = fsp.mkdir.bind(fsp);
  const origFspRm = typeof fsp.rm === "function" ? fsp.rm.bind(fsp) : null;
  const origFspOpen = fsp.open.bind(fsp);
  const origSetTimeout = globalThis.setTimeout.bind(globalThis);
  const origClearTimeout = globalThis.clearTimeout.bind(globalThis);
  const origSetInterval = globalThis.setInterval.bind(globalThis);
  const origClearInterval = globalThis.clearInterval.bind(globalThis);
  const origSetImmediate = globalThis.setImmediate.bind(globalThis);
  const origClearImmediate = globalThis.clearImmediate.bind(globalThis);

  const LOG_PATH = process.env.JEITO_CHRONOS_LOG ? resolve(process.env.JEITO_CHRONOS_LOG) : "";
  const ACTOR_ID = process.env.JEITO_CHRONOS_ACTOR_ID || `pid-${process.pid}`;
  const ACTOR_INDEX = Number.parseInt(process.env.JEITO_CHRONOS_ACTOR_INDEX || "0", 10) || 0;
  const RAW_SEED = (process.env.JEITO_SCHEDULE_SEED || "0").trim();
  const FAULTS = new Set(
    (process.env.JEITO_CHRONOS_FAULTS || "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  const STALL_THRESHOLD_MS = Math.max(
    20,
    Number.parseInt(process.env.JEITO_CHRONOS_STALL_THRESHOLD_MS || "150", 10) || 150,
  );
  const STALL_INJECT_MS = Math.max(
    STALL_THRESHOLD_MS + 110,
    Number.parseInt(process.env.JEITO_CHRONOS_STALL_INJECT_MS || String(STALL_THRESHOLD_MS + 130), 10) || 280,
  );
  const TOCTOU_ENABLED = process.env.JEITO_CHRONOS_TOCTOU === "1" || FAULTS.has("toctou");
  const WORKER_DISABLED = process.env.JEITO_CHRONOS_DISABLE_WORKER === "1";

  // ---------------------------------------------------------------------------
  // 64-bit xorshift64* deterministic PRNG from JEITO_SCHEDULE_SEED
  // ---------------------------------------------------------------------------
  function parseSeedBigInt(raw) {
    if (!raw || raw === "0" || raw === "0x0") return 0n;
    try {
      if (/^0x[0-9a-fA-F]+$/.test(raw)) return BigInt(raw) & 0xffffffffffffffffn;
      if (/^\d+$/.test(raw)) return BigInt(raw) & 0xffffffffffffffffn;
      // Hash arbitrary string deterministically (FNV-1a 64-bit).
      let h = 0xcbf29ce484222325n;
      for (let i = 0; i < raw.length; i++) {
        h ^= BigInt(raw.charCodeAt(i));
        h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
      }
      return h || 1n;
    } catch {
      return 1n;
    }
  }

  const baseSeed = parseSeedBigInt(RAW_SEED);
  const PCT_ENABLED = baseSeed !== 0n && process.env.JEITO_CHRONOS_PCT !== "0";

  function makePrng(seed64) {
    let s = (seed64 & 0xffffffffffffffffn) || 0x9e3779b97f4a7c15n;
    return {
      nextU64() {
        s ^= s >> 12n;
        s ^= (s << 25n) & 0xffffffffffffffffn;
        s ^= s >> 27n;
        return (s * 0x2545f4914f6cdd1dn) & 0xffffffffffffffffn;
      },
      nextInt(maxExclusive) {
        if (maxExclusive <= 1) return 0;
        return Number(this.nextU64() % BigInt(maxExclusive));
      },
    };
  }

  const pctPrng = makePrng(baseSeed ^ 0x517cc1b727220a95n);
  const faultPrng = makePrng(
    baseSeed ^ BigInt(ACTOR_INDEX + 1) * 0x9e3779b97f4a7c15n ^ 0x2545f4914f6cdd1dn,
  );

  // ---------------------------------------------------------------------------
  // Atomic POSIX O_APPEND JSONL Ledger (<= 512B per record <= PIPE_BUF)
  // ---------------------------------------------------------------------------
  let logFd = -1;
  if (LOG_PATH) {
    try {
      const O_APPEND = fs.constants.O_APPEND ?? 0;
      const O_CREAT = fs.constants.O_CREAT ?? 0;
      const O_WRONLY = fs.constants.O_WRONLY ?? 0;
      logFd = origOpenSync(LOG_PATH, O_APPEND | O_CREAT | O_WRONLY, 0o600);
    } catch {
      logFd = -1;
    }
  }

  function appendEvent(record) {
    if (logFd < 0) return;
    try {
      const base = {
        pid: process.pid,
        actor: ACTOR_ID,
        actorIndex: ACTOR_INDEX,
        tsNs: String(process.hrtime.bigint()),
        ...record,
      };
      let line = `${JSON.stringify(base)}\n`;
      // Enforce <= 512B so POSIX O_APPEND writes remain atomic (<= PIPE_BUF).
      if (Buffer.byteLength(line, "utf8") > 500) {
        const trimmed = { ...base };
        if (typeof trimmed.sqlOrOp === "string") trimmed.sqlOrOp = trimmed.sqlOrOp.slice(0, 96);
        if (typeof trimmed.path === "string" && trimmed.path.length > 140) {
          trimmed.path = `...${trimmed.path.slice(-136)}`;
        }
        if (typeof trimmed.from === "string" && trimmed.from.length > 100) {
          trimmed.from = `...${trimmed.from.slice(-96)}`;
        }
        line = `${JSON.stringify(trimmed)}\n`;
      }
      const buf = Buffer.from(line, "utf8");
      if (buf.length <= 512) {
        origWriteSync(logFd, buf, 0, buf.length);
      }
    } catch {
      // Never crash target process on telemetry error.
    }
  }

  // ---------------------------------------------------------------------------
  // Plane A — Out-of-Band Worker Heartbeat + External Loopback Probe
  // ---------------------------------------------------------------------------
  // Shared Int32 layout (ctrlSab):
  //   [0] heartbeat counter (bumped every 10ms by main thread)
  //   [1] inSyncOp (1 while inside wrapped SQLite / fs.*Sync call)
  //   [2] activePort (bound loopback TCP/HTTP server port, 0 if none)
  //   [3] opSeq (monotonic sync-op sequence number)
  //   [4] activePortFamily (4 = 127.0.0.1, 6 = ::1)
  //   [5] shutdownFlag (1 on process exit)
  //   [6] lastProbedOpSeq (written by worker to avoid duplicate emissions)
  //   [7] opByteLen (UTF-8 byte length of current op label in opSab)
  //   [8] inChronosInject (1 while inside Chronos's own TOCTOU/fault Atomics.wait)
  const ctrlSab = new SharedArrayBuffer(64);
  const ctrl = new Int32Array(ctrlSab);
  const opSab = new SharedArrayBuffer(512);
  const opBytes = new Uint8Array(opSab);
  const stallScratch = new Int32Array(new SharedArrayBuffer(4));
  let lastSyncOpLabel = "";
  let chronosInjectAccumMs = 0;

  function stampCurrentSyncOp(label) {
    const clean = String(label || "sync_op").replace(/\s+/g, " ").trim().slice(0, 200);
    lastSyncOpLabel = clean;
    const encoded = Buffer.from(clean, "utf8");
    const len = Math.min(encoded.length, opBytes.length);
    for (let i = 0; i < len; i++) opBytes[i] = encoded[i];
    Atomics.store(ctrl, 7, len);
    Atomics.add(ctrl, 3, 1);
    Atomics.store(ctrl, 1, 1);
    return clean;
  }

  function clearCurrentSyncOp() {
    Atomics.store(ctrl, 1, 0);
  }

  const activeServerPorts = new Map(); // server -> { port, family }
  function syncActivePortSlot() {
    let chosen = null;
    for (const entry of activeServerPorts.values()) {
      chosen = entry;
      break;
    }
    if (chosen) {
      Atomics.store(ctrl, 4, chosen.family);
      Atomics.store(ctrl, 2, chosen.port);
    } else {
      Atomics.store(ctrl, 2, 0);
    }
  }

  const origNetListen = net.Server.prototype.listen;
  net.Server.prototype.listen = function chronosListen(...args) {
    const srv = this;
    const onListening = () => {
      try {
        const addr = srv.address();
        if (addr && typeof addr === "object" && typeof addr.port === "number" && addr.port > 0) {
          const host = String(addr.address || "");
          const isLoopbackOrAny =
            host === "127.0.0.1" ||
            host === "localhost" ||
            host === "::1" ||
            host === "0.0.0.0" ||
            host === "::" ||
            host === "";
          if (isLoopbackOrAny) {
            const family = host === "::1" ? 6 : 4;
            activeServerPorts.set(srv, { port: addr.port, family });
            syncActivePortSlot();
            appendEvent({ plane: "A", op: "server_listen", port: addr.port, host: host || "0.0.0.0" });
          }
        }
      } catch {}
    };
    const onClose = () => {
      if (activeServerPorts.delete(srv)) {
        syncActivePortSlot();
      }
    };
    srv.once("listening", onListening);
    srv.once("close", onClose);
    return origNetListen.apply(this, args);
  };

  let monitorWorker = null;
  let heartbeatTimer = null;

  let lastBeatAt = performance.now();
  let mainStallRecorded = false;
  const recordMainThreadLag = (now) => {
    const rawGap = now - lastBeatAt - chronosInjectAccumMs;
    lastBeatAt = now;
    chronosInjectAccumMs = 0;
    const gapMs = Math.round(rawGap);
    if (gapMs >= STALL_THRESHOLD_MS) {
      mainStallRecorded = true;
      appendEvent({
        plane: "A",
        op: "event_loop_stall",
        sqlOrOp: lastSyncOpLabel || "main_thread_stall",
        durationMs: gapMs,
        port: Atomics.load(ctrl, 2),
      });
    }
  };

  if (!WORKER_DISABLED) {
    heartbeatTimer = origSetInterval(() => {
      const now = performance.now();
      if (Atomics.load(ctrl, 0) > 0) {
        recordMainThreadLag(now);
      } else {
        lastBeatAt = now;
        chronosInjectAccumMs = 0;
      }
      Atomics.add(ctrl, 0, 1);
    }, 10);
    if (typeof heartbeatTimer.unref === "function") heartbeatTimer.unref();

    const workerCode = `
      const { workerData } = require("node:worker_threads");
      const net = require("node:net");
      const fs = require("node:fs");
      const { performance } = require("node:perf_hooks");

      const ctrl = new Int32Array(workerData.ctrlSab);
      const opBytes = new Uint8Array(workerData.opSab);
      const logPath = workerData.logPath;
      const parentPid = workerData.parentPid;
      const actorId = workerData.actorId;
      const thresholdMs = workerData.thresholdMs;
      const probeTriggerMs = Math.max(35, Math.min(thresholdMs, 60));
      const probeTimeoutMs = 100;

      let logFd = -1;
      if (logPath) {
        try {
          logFd = fs.openSync(logPath, fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_WRONLY, 0o600);
        } catch { logFd = -1; }
      }

      function readOpLabel() {
        const len = Math.max(0, Math.min(opBytes.length, Atomics.load(ctrl, 7)));
        if (len === 0) return "unknown_sync_op";
        return Buffer.from(opBytes.buffer, opBytes.byteOffset, len).toString("utf8");
      }

      function emitRecord(rec) {
        if (logFd < 0) return;
        try {
          const line = JSON.stringify({
            pid: parentPid,
            actor: actorId,
            tsNs: String(process.hrtime.bigint()),
            ...rec,
          }) + "\\n";
          const buf = Buffer.from(line, "utf8");
          if (buf.length <= 512) fs.writeSync(logFd, buf, 0, buf.length);
        } catch {}
      }

      let lastHb = Atomics.load(ctrl, 0);
      let lastChangeAt = performance.now();
      let probeInFlight = false;
      let lastStallHb = -1;

      function runLoopbackProbe(port, family, opSeq, sqlOrOp, freezeStartMs) {
        probeInFlight = true;
        const host = family === 6 ? "::1" : "127.0.0.1";
        const t0 = performance.now();
        let settled = false;
        const sock = net.createConnection({ host, port });

        const finish = (timedOut, errMsg) => {
          if (settled) return;
          settled = true;
          probeInFlight = false;
          try { sock.destroy(); } catch {}
          if (timedOut) {
            const freezeMs = Math.round(performance.now() - freezeStartMs);
            emitRecord({
              plane: "A",
              op: "MAIN_THREAD_FREEZE_DURING_SERVER",
              sqlOrOp: sqlOrOp.slice(0, 120),
              port,
              probeTimeoutMs,
              freezeMs,
              detail: errMsg || "loopback_probe_timeout",
            });
          }
        };

        const timer = setTimeout(() => {
          finish(true, "loopback_http_timeout_" + probeTimeoutMs + "ms");
        }, probeTimeoutMs);

        sock.on("connect", () => {
          try {
            sock.write("GET /health HTTP/1.1\\r\\nHost: localhost\\r\\nConnection: close\\r\\n\\r\\n");
          } catch (e) {
            clearTimeout(timer);
            finish(true, e && e.message ? e.message : "write_failed");
          }
        });
        sock.once("data", () => {
          clearTimeout(timer);
          finish(false);
        });
        sock.on("error", (err) => {
          clearTimeout(timer);
          const elapsed = performance.now() - t0;
          finish(elapsed >= 20, err && err.code ? err.code : "connect_error");
        });
      }

      const poll = setInterval(() => {
        if (Atomics.load(ctrl, 5) === 1) {
          clearInterval(poll);
          if (logFd >= 0) { try { fs.closeSync(logFd); } catch {} }
          process.exit(0);
          return;
        }
        const now = performance.now();
        const hb = Atomics.load(ctrl, 0);
        if (hb !== lastHb) {
          lastHb = hb;
          lastChangeAt = now;
          return;
        }
        if (Atomics.load(ctrl, 8) === 1) {
          lastChangeAt = now;
          return;
        }
        const staleMs = now - lastChangeAt;
        const activePort = Atomics.load(ctrl, 2);
        const inSync = Atomics.load(ctrl, 1);
        const opSeq = Atomics.load(ctrl, 3);
        const lastProbed = Atomics.load(ctrl, 6);

        if (activePort > 0 && !probeInFlight && staleMs >= probeTriggerMs && (inSync === 1 || staleMs >= thresholdMs)) {
          if (opSeq !== lastProbed || opSeq === 0) {
            Atomics.store(ctrl, 6, opSeq);
            const family = Atomics.load(ctrl, 4) || 4;
            runLoopbackProbe(activePort, family, opSeq, readOpLabel(), lastChangeAt);
          }
        } else if (activePort === 0 && hb > 0 && staleMs >= thresholdMs && hb !== lastStallHb) {
          lastStallHb = hb;
          emitRecord({
            plane: "A",
            op: "event_loop_stall",
            sqlOrOp: inSync === 1 ? readOpLabel() : "main_thread_stall",
            durationMs: Math.round(staleMs),
            port: 0,
          });
        }
      }, 10);
    `;

    try {
      const workerEnv = { ...process.env, JEITO_CHRONOS_INTERNAL_WORKER: "1", JEITO_CHRONOS_ACTIVE: "0" };
      delete workerEnv.NODE_OPTIONS;
      monitorWorker = new Worker(workerCode, {
        eval: true,
        execArgv: [],
        env: workerEnv,
        workerData: {
          ctrlSab,
          opSab,
          logPath: LOG_PATH,
          parentPid: process.pid,
          actorId: ACTOR_ID,
          thresholdMs: STALL_THRESHOLD_MS,
        },
      });
      monitorWorker.unref();
      monitorWorker.on("error", () => {});
    } catch {
      monitorWorker = null;
    }

    process.once("beforeExit", () => {
      if (!mainStallRecorded) {
        recordMainThreadLag(performance.now());
      }
    });
    process.once("exit", () => {
      if (!mainStallRecorded && Atomics.load(ctrl, 0) > 0) {
        recordMainThreadLag(performance.now());
      }
      Atomics.store(ctrl, 5, 1);
      if (heartbeatTimer) origClearInterval(heartbeatTimer);
    });
  }

  // Wrap node:sqlite DatabaseSync.prototype.exec & StatementSync.prototype.{all,get,run}
  const SQL_STALL_OP_RE = /^\s*(DELETE|VACUUM|UPDATE|SELECT|INSERT|REINDEX|ANALYZE)\b/i;
  let sqliteStallsInjected = 0;

  function maybeInjectSqliteStall(sqlText) {
    if (!FAULTS.has("sqlite_stall")) return 0;
    if (sqliteStallsInjected >= 2) return 0;
    if (!SQL_STALL_OP_RE.test(String(sqlText || ""))) return 0;
    const activePort = Atomics.load(ctrl, 2);
    // Only stall when an active server port is listening (01a22bb pattern), unless explicitly forced.
    if (activePort <= 0 && process.env.JEITO_CHRONOS_STALL_WITHOUT_SERVER !== "1") return 0;
    sqliteStallsInjected++;
    const jitter = baseSeed !== 0n ? faultPrng.nextInt(35) : 0;
    const stallMs = STALL_INJECT_MS + jitter;
    Atomics.wait(stallScratch, 0, 0, stallMs);
    return stallMs;
  }

  if (sqliteMod?.DatabaseSync?.prototype) {
    const dbProto = sqliteMod.DatabaseSync.prototype;
    const recordedSqlitePaths = new Set();
    const recordSqliteDbTouch = (dbInstance) => {
      try {
        if (!dbInstance || typeof dbInstance.location !== "function") return;
        const loc = dbInstance.location();
        if (typeof loc !== "string" || !loc || loc === ":memory:") return;
        const canon = canonicalizePath(loc);
        if (!canon || shouldIgnoreFsPath(canon) || recordedSqlitePaths.has(canon)) return;
        recordedSqlitePaths.add(canon);
        appendEvent({ plane: "B", op: "sqlite_touch", path: canon });
      } catch {}
    };
    if (typeof dbProto.open === "function") {
      const origOpen = dbProto.open;
      dbProto.open = function chronosDbOpen(...args) {
        const res = origOpen.apply(this, args);
        recordSqliteDbTouch(this);
        return res;
      };
    }
    if (typeof dbProto.prepare === "function") {
      const origPrepare = dbProto.prepare;
      dbProto.prepare = function chronosDbPrepare(...args) {
        recordSqliteDbTouch(this);
        return origPrepare.apply(this, args);
      };
    }
    if (typeof dbProto.exec === "function") {
      const origExec = dbProto.exec;
      dbProto.exec = function chronosDbExec(sql, ...rest) {
        recordSqliteDbTouch(this);
        const sqlStr = String(sql ?? "");
        const label = stampCurrentSyncOp(`DatabaseSync.exec("${sqlStr.slice(0, 96)}")`);
        const t0 = performance.now();
        try {
          maybeInjectSqliteStall(sqlStr);
          return origExec.call(this, sql, ...rest);
        } finally {
          const durationMs = Math.round(performance.now() - t0);
          clearCurrentSyncOp();
          if (durationMs >= STALL_THRESHOLD_MS) {
            appendEvent({
              plane: "A",
              op: "sync_stall",
              sqlOrOp: label,
              durationMs,
              port: Atomics.load(ctrl, 2),
            });
          }
        }
      };
    }

    const stmtProto = sqliteMod.StatementSync?.prototype;
    if (stmtProto) {
      for (const methodName of ["all", "get", "run"]) {
        if (typeof stmtProto[methodName] !== "function") continue;
        const origMethod = stmtProto[methodName];
        stmtProto[methodName] = function chronosStmtMethod(...args) {
          let sqlStr = "";
          try {
            sqlStr = String(this.sourceSQL ?? "");
          } catch {}
          const label = stampCurrentSyncOp(`StatementSync.${methodName}("${sqlStr.slice(0, 96)}")`);
          const t0 = performance.now();
          try {
            maybeInjectSqliteStall(sqlStr);
            return origMethod.apply(this, args);
          } finally {
            const durationMs = Math.round(performance.now() - t0);
            clearCurrentSyncOp();
            if (durationMs >= STALL_THRESHOLD_MS) {
              appendEvent({
                plane: "A",
                op: "sync_stall",
                sqlOrOp: label,
                durationMs,
                port: Atomics.load(ctrl, 2),
              });
            }
          }
        };
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Plane B — Cross-Process POSIX O_APPEND Write-Set Ledger & TOCTOU Amplifier
  // ---------------------------------------------------------------------------
  const toctouScratch = new Int32Array(new SharedArrayBuffer(4));
  const activeLockPaths = new Set(); // canonical lockfile paths held by this PID
  const lockedTargetPaths = new Map(); // canonical target path -> count of locks held
  const fdToLockPath = new Map(); // fd -> canonical lockfile path
  const recentReadPaths = new Map(); // canonical file path -> timestamp
  const recentReadDirs = new Map(); // canonical dir -> last read target path

  function normalizePathArg(p) {
    if (typeof p === "string") return p;
    if (p instanceof URL) {
      try {
        return p.pathname;
      } catch {
        return "";
      }
    }
    if (Buffer.isBuffer(p)) return p.toString("utf8");
    return "";
  }

  function canonicalizePath(raw) {
    const str = normalizePathArg(raw);
    if (!str) return "";
    const abs = isAbsolute(str) ? resolve(str) : resolve(process.cwd(), str);
    try {
      return origRealpathSync(abs);
    } catch {
      const parts = [];
      let cur = abs;
      for (let depth = 0; depth < 16; depth++) {
        const parent = dirname(cur);
        if (parent === cur) break;
        const seg = cur.slice(parent.length + (parent.endsWith("/") ? 0 : 1));
        parts.unshift(seg);
        cur = parent;
        try {
          return join(origRealpathSync(cur), ...parts);
        } catch {}
      }
      return abs;
    }
  }

  const CANON_LOG_PATH = LOG_PATH ? canonicalizePath(LOG_PATH) : "";
  const CANON_COMPILE_CACHE = process.env.NODE_COMPILE_CACHE
    ? canonicalizePath(process.env.NODE_COMPILE_CACHE)
    : "";

  const TOOLCHAIN_CACHE_OR_LOG_RE =
    /(?:^|\/)(?:\.npm|\.pnpm-store|\.yarn|\.cache|\.cargo|\.rustup)(?:\/|$)|\/Library\/Caches(?:\/|$)|\/node_modules\/\.cache(?:\/|$)/;

  function shouldIgnoreFsPath(canonPath) {
    if (!canonPath) return true;
    if (CANON_LOG_PATH && canonPath === CANON_LOG_PATH) return true;
    if (CANON_COMPILE_CACHE && (canonPath === CANON_COMPILE_CACHE || canonPath.startsWith(`${CANON_COMPILE_CACHE}/`))) return true;
    if (canonPath.startsWith("/dev/") || canonPath.startsWith("/proc/") || canonPath.startsWith("/sys/")) return true;
    if (canonPath.includes("/node_modules/") || canonPath.endsWith("chronos-preload.mjs")) return true;
    if (canonPath.includes("/.cache/v8/") || canonPath.includes("/v8-compile-cache")) return true;
    if (TOOLCHAIN_CACHE_OR_LOG_RE.test(canonPath.replace(/\\/g, "/"))) return true;
    if (/\/\.chronos-(?:actor|setup|invariant|fn)-runner\.mjs$|\/\.chronos-probe-test-/.test(canonPath)) return true;
    return false;
  }

  function isCodeFilePath(canonPath) {
    return /\.(?:mjs|cjs|js|ts|tsx|jsx|d\.ts|map|node|wasm)$/i.test(canonPath);
  }

  const CANON_CWD = canonicalizePath(process.cwd());
  const CANON_TMP = canonicalizePath(os.tmpdir());
  const SELF_PRELOAD_MARK = "chronos-preload.mjs";
  const HARNESS_MODULE_RE = /(?:^node:|\/node_modules\/(?:@?vitest|tinypool|jest|@jest|mocha|chai|ava|tap|playwright|@playwright|undici)\/)/i;

  function isPackageManifestPath(canonPath) {
    const norm = canonPath.replace(/\\/g, "/");
    const base = norm.slice(norm.lastIndexOf("/") + 1).toLowerCase();
    return (
      base === "package.json"
      || base === "package-lock.json"
      || base === "npm-shrinkwrap.json"
      || /^tsconfig(?:\.[^/]+)?\.json$/.test(base)
      || /^jsconfig(?:\.[^/]+)?\.json$/.test(base)
    );
  }

  function isWorkspaceOrTempStatePath(canonPath) {
    if (!canonPath) return false;
    const norm = canonPath.replace(/\\/g, "/");
    const curCwd = canonicalizePath(process.cwd()).replace(/\\/g, "/");
    const initCwd = CANON_CWD.replace(/\\/g, "/");
    const initTmp = CANON_TMP.replace(/\\/g, "/");
    if (initCwd && norm.startsWith(`${initCwd}/`)) return true;
    if (curCwd && curCwd !== initCwd && norm.startsWith(`${curCwd}/`)) return true;
    if (initTmp && norm.startsWith(`${initTmp}/`)) return true;
    if (
      norm.startsWith("/tmp/")
      || norm.startsWith("/private/tmp/")
      || norm.startsWith("/var/tmp/")
      || norm.startsWith("/private/var/tmp/")
      || norm.startsWith("/var/folders/")
      || norm.startsWith("/private/var/folders/")
    ) {
      return true;
    }
    return false;
  }

  function isTrackedStateReadPath(canonPath) {
    return !shouldIgnoreFsPath(canonPath) && !isCodeFilePath(canonPath) && !isPackageManifestPath(canonPath);
  }

  function isExclusiveOpenFlags(flags) {
    if (typeof flags === "string") return flags.includes("x");
    if (typeof flags === "number") {
      const O_EXCL = fs.constants.O_EXCL ?? 0;
      return O_EXCL !== 0 && (flags & O_EXCL) !== 0;
    }
    return false;
  }

  function isMutatingOpenFlags(flags) {
    if (typeof flags === "string") return /[wax+]/.test(flags);
    if (typeof flags === "number") {
      const mask =
        (fs.constants.O_WRONLY ?? 0)
        | (fs.constants.O_RDWR ?? 0)
        | (fs.constants.O_CREAT ?? 0)
        | (fs.constants.O_APPEND ?? 0)
        | (fs.constants.O_TRUNC ?? 0)
        | (fs.constants.O_EXCL ?? 0);
      return mask !== 0 && (flags & mask) !== 0;
    }
    return false;
  }

  function isAppendWriteOptions(options) {
    if (!options || typeof options !== "object") return false;
    const flag = options.flag;
    if (typeof flag === "string") return flag.includes("a");
    if (typeof flag === "number") {
      const O_APPEND = fs.constants.O_APPEND ?? 0;
      return O_APPEND !== 0 && (flag & O_APPEND) !== 0;
    }
    return false;
  }
  function targetPathForLock(lockCanon) {
    if (lockCanon.endsWith(".lock")) return lockCanon.slice(0, -5);
    return lockCanon;
  }

  function recordLockAcquire(lockCanon, fd) {
    activeLockPaths.add(lockCanon);
    if (typeof fd === "number" && fd >= 0) fdToLockPath.set(fd, lockCanon);
    const target = targetPathForLock(lockCanon);
    lockedTargetPaths.set(target, (lockedTargetPaths.get(target) || 0) + 1);
    appendEvent({ plane: "B", op: "lock_acquire", path: lockCanon, target });
  }

  function recordLockRelease(lockCanon) {
    if (!activeLockPaths.delete(lockCanon)) return;
    const target = targetPathForLock(lockCanon);
    const next = (lockedTargetPaths.get(target) || 1) - 1;
    if (next <= 0) lockedTargetPaths.delete(target);
    else lockedTargetPaths.set(target, next);
    appendEvent({ plane: "B", op: "lock_release", path: lockCanon, target });
  }

  function isPathLocked(canonPath) {
    if (!canonPath) return false;
    if ((lockedTargetPaths.get(canonPath) || 0) > 0) return true;
    if (activeLockPaths.has(`${canonPath}.lock`)) return true;
    // If writing a temp file in the same dir as a locked target, treat as locked too.
    const dir = dirname(canonPath);
    for (const target of lockedTargetPaths.keys()) {
      if (dirname(target) === dir) return true;
    }
    return false;
  }

  const ACTOR_COUNT = Number.parseInt(process.env.JEITO_CHRONOS_ACTORS || "1", 10) || 1;

  function hasPeerOpInLedger(targetPath, opNames) {
    if (!LOG_PATH) return false;
    try {
      const raw = origReadFileSync(LOG_PATH, "utf8");
      const myPidTag = `"pid":${process.pid},`;
      const dirTag = dirname(targetPath);
      for (const line of raw.split("\n")) {
        if (!line || line.includes(myPidTag)) continue;
        if (!line.includes(targetPath) && !line.includes(dirTag)) continue;
        for (const opName of opNames) {
          if (line.includes(`"op":"${opName}"`)) return true;
        }
      }
    } catch {}
    return false;
  }

  function computeToctouPauseMs(canonPath) {
    if (!TOCTOU_ENABLED && !FAULTS.has("slow_fs")) return 0;
    if (isPathLocked(canonPath)) return 0;
    const hasRecentRead =
      recentReadPaths.has(canonPath) || recentReadDirs.has(dirname(canonPath));
    if (!hasRecentRead && !FAULTS.has("slow_fs")) return 0;
    // Deterministic 5..35ms pause derived from seed + actor index.
    const slowActorIdx = Number(baseSeed & 1n);
    const isSlowActor = (ACTOR_INDEX & 1) === slowActorIdx;
    return isSlowActor ? 20 + faultPrng.nextInt(16) : 5 + faultPrng.nextInt(10);
  }

  function maybeInjectSyncToctouPause(canonPath) {
    const ms = computeToctouPauseMs(canonPath);
    if (ms <= 0) return;
    const slowActorIdx = Number(baseSeed & 1n);
    const isSlowActor = (ACTOR_INDEX & 1) === slowActorIdx;
    // In multi-actor mode, wait briefly for the peer PID to finish booting and log its
    // unlocked read (absorbed up to 150ms), then let the fast actor commit first so the
    // slow actor reliably exposes the stale-read lost update deterministically across replays.
    const pauseStart = performance.now();
    Atomics.store(ctrl, 8, 1);
    try {
      if (ACTOR_COUNT >= 2 && LOG_PATH) {
        const rendezvousDeadline = performance.now() + 150;
        while (performance.now() < rendezvousDeadline && !hasPeerOpInLedger(canonPath, ["read"])) {
          Atomics.wait(toctouScratch, 0, 0, 4);
        }
        if (isSlowActor) {
          const writeWaitDeadline = performance.now() + Math.max(ms, 80);
          while (performance.now() < writeWaitDeadline && !hasPeerOpInLedger(canonPath, ["write", "rename", "append"])) {
            Atomics.wait(toctouScratch, 0, 0, 4);
          }
          return;
        }
      }
      Atomics.wait(toctouScratch, 0, 0, ms);
    } finally {
      chronosInjectAccumMs += Math.max(0, performance.now() - pauseStart);
      Atomics.store(ctrl, 8, 0);
    }
  }

  async function maybeInjectAsyncToctouPause(canonPath) {
    const ms = computeToctouPauseMs(canonPath);
    if (ms <= 0) return;
    const slowActorIdx = Number(baseSeed & 1n);
    const isSlowActor = (ACTOR_INDEX & 1) === slowActorIdx;
    if (ACTOR_COUNT >= 2 && LOG_PATH) {
      const rendezvousDeadline = performance.now() + 150;
      while (performance.now() < rendezvousDeadline && !hasPeerOpInLedger(canonPath, ["read"])) {
        await new Promise((res) => origSetTimeout(res, 4));
      }
      if (isSlowActor) {
        const writeWaitDeadline = performance.now() + Math.max(ms, 80);
        while (performance.now() < writeWaitDeadline && !hasPeerOpInLedger(canonPath, ["write", "rename", "append"])) {
          await new Promise((res) => origSetTimeout(res, 4));
        }
        return;
      }
    }
    await new Promise((res) => origSetTimeout(res, ms));
  }

  // Patch sync fs methods
  fs.openSync = function chronosOpenSync(p, flags, mode) {
    const fd = origOpenSync(p, flags, mode);
    const canon = canonicalizePath(p);
    if (!shouldIgnoreFsPath(canon)) {
      if (isExclusiveOpenFlags(flags)) {
        recordLockAcquire(canon, fd);
      } else if (isMutatingOpenFlags(flags)) {
        appendEvent({ plane: "B", op: "open_write", path: canon, hasLock: isPathLocked(canon) });
      }
    }
    return fd;
  };

  fs.closeSync = function chronosCloseSync(fd) {
    const lockCanon = fdToLockPath.get(fd);
    if (lockCanon) {
      fdToLockPath.delete(fd);
      // Do not release .lock until unlinkSync so lock stays active through closeSync + unlinkSync.
      if (!lockCanon.endsWith(".lock")) recordLockRelease(lockCanon);
    }
    return origCloseSync(fd);
  };

  fs.readFileSync = function chronosReadFileSync(p, options) {
    const canon = canonicalizePath(p);
    const ignored = !isTrackedStateReadPath(canon);
    const label = ignored ? "" : stampCurrentSyncOp(`fs.readFileSync("${canon.slice(-64)}")`);
    const t0 = performance.now();
    try {
      const res = origReadFileSync(p, options);
      if (!ignored) {
        recentReadPaths.set(canon, Date.now());
        recentReadDirs.set(dirname(canon), canon);
        appendEvent({ plane: "B", op: "read", path: canon, hasLock: isPathLocked(canon) });
      }
      return res;
    } catch (err) {
      if (!ignored && err && err.code === "ENOENT") {
        recentReadPaths.set(canon, Date.now());
        recentReadDirs.set(dirname(canon), canon);
        appendEvent({ plane: "B", op: "read", path: canon, hasLock: isPathLocked(canon) });
      }
      throw err;
    } finally {
      if (!ignored) {
        const durationMs = Math.round(performance.now() - t0);
        clearCurrentSyncOp();
        if (durationMs >= STALL_THRESHOLD_MS) {
          appendEvent({
            plane: "A",
            op: "sync_stall",
            sqlOrOp: label,
            durationMs,
            port: Atomics.load(ctrl, 2),
          });
        }
      }
    }
  };

  fs.existsSync = function chronosExistsSync(p) {
    const exists = origExistsSync(p);
    const canon = canonicalizePath(p);
    if (
      isTrackedStateReadPath(canon)
      && isWorkspaceOrTempStatePath(canon)
      && !canon.endsWith(".lock")
      && !canon.endsWith(".tmp")
      && !isHarnessInternalCaller()
    ) {
      let isDir = false;
      if (exists) {
        try {
          isDir = origLstatSync(p).isDirectory();
        } catch {
          isDir = false;
        }
      }
      if (!isDir) {
        recentReadPaths.set(canon, Date.now());
        appendEvent({ plane: "B", op: "read", path: canon, hasLock: isPathLocked(canon) });
      }
    }
    return exists;
  };

  fs.writeFileSync = function chronosWriteFileSync(p, data, options) {
    const canon = canonicalizePath(p);
    const ignored = shouldIgnoreFsPath(canon);
    const isAppend = isAppendWriteOptions(options);
    if (!ignored && (!isAppend || recentReadPaths.has(canon))) {
      maybeInjectSyncToctouPause(canon);
    }
    const label = ignored ? "" : stampCurrentSyncOp(`fs.writeFileSync("${canon.slice(-64)}")`);
    const t0 = performance.now();
    try {
      const res = origWriteFileSync(p, data, options);
      if (!ignored) {
        appendEvent({ plane: "B", op: isAppend ? "append" : "write", path: canon, hasLock: isPathLocked(canon) });
      }
      return res;
    } finally {
      if (!ignored) {
        const durationMs = Math.round(performance.now() - t0);
        clearCurrentSyncOp();
        if (durationMs >= STALL_THRESHOLD_MS) {
          appendEvent({
            plane: "A",
            op: "sync_stall",
            sqlOrOp: label,
            durationMs,
            port: Atomics.load(ctrl, 2),
          });
        }
      }
    }
  };

  fs.renameSync = function chronosRenameSync(oldPath, newPath) {
    const fromCanon = canonicalizePath(oldPath);
    const toCanon = canonicalizePath(newPath);
    if (!shouldIgnoreFsPath(toCanon)) {
      maybeInjectSyncToctouPause(toCanon);
    }
    const res = origRenameSync(oldPath, newPath);
    if (!shouldIgnoreFsPath(toCanon)) {
      appendEvent({
        plane: "B",
        op: "rename",
        from: fromCanon,
        path: toCanon,
        hasLock: isPathLocked(toCanon),
      });
    }
    return res;
  };

  fs.unlinkSync = function chronosUnlinkSync(p) {
    const canon = canonicalizePath(p);
    const res = origUnlinkSync(p);
    if (activeLockPaths.has(canon)) {
      recordLockRelease(canon);
    } else if (!shouldIgnoreFsPath(canon)) {
      appendEvent({ plane: "B", op: "unlink", path: canon });
    }
    return res;
  };

  fs.appendFileSync = function chronosAppendFileSync(p, data, options) {
    const canon = canonicalizePath(p);
    const ignored = shouldIgnoreFsPath(canon);
    if (!ignored && recentReadPaths.has(canon)) {
      maybeInjectSyncToctouPause(canon);
    }
    const res = origAppendFileSync(p, data, options);
    if (!ignored) {
      appendEvent({ plane: "B", op: "append", path: canon, hasLock: isPathLocked(canon) });
    }
    return res;
  };

  fs.mkdirSync = function chronosMkdirSync(p, options) {
    const res = origMkdirSync(p, options);
    const canon = canonicalizePath(p);
    if (!shouldIgnoreFsPath(canon)) {
      appendEvent({ plane: "B", op: "mkdir", path: canon });
    }
    return res;
  };

  if (origRmSync) {
    fs.rmSync = function chronosRmSync(p, options) {
      const canon = canonicalizePath(p);
      const res = origRmSync(p, options);
      if (!shouldIgnoreFsPath(canon)) {
        appendEvent({ plane: "B", op: "rm", path: canon });
      }
      return res;
    };
  }
  // ---------------------------------------------------------------------------
  // Plane C — Seeded Burckhardt PCT (d=3) Async Callback Priority Scheduler
  // ---------------------------------------------------------------------------
  const PCT_MAX_DELAY_MS = 5;
  const PCT_MAX_HOLD_MS = 50;
  const PCT_EST_STEPS = 24;

  function isHarnessInternalCaller() {
    const prevPrepare = Error.prepareStackTrace;
    try {
      const holder = {};
      Error.prepareStackTrace = (_err, stack) => stack;
      Error.captureStackTrace(holder, isHarnessInternalCaller);
      const frames = holder.stack;
      if (!Array.isArray(frames)) return false;
      for (let i = 0; i < Math.min(frames.length, 6); i++) {
        const fn = frames[i]?.getFileName?.() || "";
        if (!fn) continue;
        if (fn.includes(SELF_PRELOAD_MARK)) continue;
        return HARNESS_MODULE_RE.test(fn);
      }
      return false;
    } catch {
      return false;
    } finally {
      Error.prepareStackTrace = prevPrepare;
    }
  }

  // Pick d-1 = 2 deterministic priority-inversion steps in [1..PCT_EST_STEPS].
  let pctK1 = 1 + pctPrng.nextInt(PCT_EST_STEPS);
  let pctK2 = 1 + pctPrng.nextInt(PCT_EST_STEPS);
  if (pctK2 === pctK1) pctK2 = (pctK1 % PCT_EST_STEPS) + 1;
  if (pctK1 > pctK2) [pctK1, pctK2] = [pctK2, pctK1];

  let pctNextId = 1;
  let pctStep = 0;
  let pctLogged = 0;
  const pctQueue = []; // { id, kind, priority, cb, args, cancelled, enqueuedAt, unrefd }
  const pctById = new Map();
  let pctDrainTimer = null;

  function schedulePctDrain() {
    if (pctDrainTimer !== null || pctQueue.length === 0) return;
    pctDrainTimer = origSetImmediate(() => {
      pctDrainTimer = null;
      drainOnePctTask();
    });
    const allUnrefd = pctQueue.every((item) => item.unrefd);
    if (allUnrefd && typeof pctDrainTimer.unref === "function") {
      pctDrainTimer.unref();
    }
  }
  function drainOnePctTask() {
    // Drop cancelled entries.
    for (let i = pctQueue.length - 1; i >= 0; i--) {
      if (pctQueue[i].cancelled) {
        pctById.delete(pctQueue[i].id);
        pctQueue.splice(i, 1);
      }
    }
    if (pctQueue.length === 0) return;

    const now = performance.now();
    // Hard wall-clock safety escape: flush any aged task immediately.
    let chosenIdx = pctQueue.findIndex((item) => now - item.enqueuedAt >= PCT_MAX_HOLD_MS);
    let inverted = false;

    if (chosenIdx < 0) {
      pctStep++;
      // Sort descending by priority (highest priority first; tie-break by id).
      pctQueue.sort((a, b) => (b.priority - a.priority) || (a.id - b.id));
      // Burckhardt PCT (d=3) priority inversion at steps k1 and k2:
      if ((pctStep === pctK1 || pctStep === pctK2) && pctQueue.length > 1) {
        const demoted = pctQueue[0];
        demoted.priority = pctStep === pctK1 ? 2 : 1;
        inverted = true;
        pctQueue.sort((a, b) => (b.priority - a.priority) || (a.id - b.id));
      }
      chosenIdx = 0;
    }

    const task = pctQueue.splice(chosenIdx, 1)[0];
    pctById.delete(task.id);

    if (pctLogged < 200) {
      pctLogged++;
      appendEvent({
        plane: "C",
        op: "pct_dispatch",
        kind: task.kind,
        id: task.id,
        priority: task.priority,
        step: pctStep,
        inverted,
      });
    }

    // Schedule next drain before invoking callback so new callbacks enqueued during cb coalesce.
    if (pctQueue.length > 0) {
      schedulePctDrain();
    }

    try {
      task.cb(...task.args);
    } catch (err) {
      // Surface uncaught errors identically to native Node timers.
      origSetImmediate(() => {
        throw err;
      });
    }
  }

  function enqueuePct(kind, cb, args) {
    const id = pctNextId++;
    const priority = 10 + pctPrng.nextInt(1_000_000);
    const entry = {
      id,
      kind,
      priority,
      cb,
      args,
      cancelled: false,
      enqueuedAt: performance.now(),
      unrefd: false,
    };
    pctQueue.push(entry);
    pctById.set(id, entry);
    schedulePctDrain();
    return {
      __chronosPctId: id,
      ref() {
        entry.unrefd = false;
        return this;
      },
      unref() {
        entry.unrefd = true;
        return this;
      },
      hasRef() {
        return !entry.unrefd;
      },
      refresh() {
        return this;
      },
      [Symbol.toPrimitive]() {
        return id;
      },
    };
  }

  function pctYieldPromise(kind) {
    if (!PCT_ENABLED) return Promise.resolve();
    return new Promise((res) => {
      enqueuePct(kind, res, []);
    });
  }

  if (PCT_ENABLED) {
    globalThis.setTimeout = function chronosSetTimeout(cb, delay, ...args) {
      const ms = Number(delay) || 0;
      if (typeof cb === "function" && ms >= 0 && ms <= PCT_MAX_DELAY_MS && !isHarnessInternalCaller()) {
        return enqueuePct("setTimeout", cb, args);
      }
      return origSetTimeout(cb, delay, ...args);
    };

    globalThis.clearTimeout = function chronosClearTimeout(handle) {
      if (handle && typeof handle === "object" && typeof handle.__chronosPctId === "number") {
        const entry = pctById.get(handle.__chronosPctId);
        if (entry) entry.cancelled = true;
        return;
      }
      return origClearTimeout(handle);
    };

    globalThis.setImmediate = function chronosSetImmediate(cb, ...args) {
      if (typeof cb === "function" && !isHarnessInternalCaller()) {
        return enqueuePct("setImmediate", cb, args);
      }
      return origSetImmediate(cb, ...args);
    };

    globalThis.clearImmediate = function chronosClearImmediate(handle) {
      if (handle && typeof handle === "object" && typeof handle.__chronosPctId === "number") {
        const entry = pctById.get(handle.__chronosPctId);
        if (entry) entry.cancelled = true;
        return;
      }
      return origClearImmediate(handle);
    };
  }

  // Patch async fs.promises methods (Plane B logging + TOCTOU + Plane C PCT completion)
  const wrapFspReadFile = async function chronosFspReadFile(p, options) {
    const fromHarness = PCT_ENABLED && isHarnessInternalCaller();
    const canon = canonicalizePath(p);
    const tracked = isTrackedStateReadPath(canon);
    let res;
    try {
      res = await origFspReadFile(p, options);
    } catch (err) {
      if (tracked && err && err.code === "ENOENT") {
        recentReadPaths.set(canon, Date.now());
        recentReadDirs.set(dirname(canon), canon);
        appendEvent({ plane: "B", op: "read", path: canon, hasLock: isPathLocked(canon) });
      }
      throw err;
    }
    if (tracked) {
      recentReadPaths.set(canon, Date.now());
      recentReadDirs.set(dirname(canon), canon);
      appendEvent({ plane: "B", op: "read", path: canon, hasLock: isPathLocked(canon) });
    }
    if (!fromHarness) await pctYieldPromise("fs.promises.readFile");
    return res;
  };

  const wrapFspWriteFile = async function chronosFspWriteFile(p, data, options) {
    const fromHarness = PCT_ENABLED && isHarnessInternalCaller();
    const canon = canonicalizePath(p);
    const ignored = shouldIgnoreFsPath(canon);
    const isAppend = isAppendWriteOptions(options);
    if (!ignored && (!isAppend || recentReadPaths.has(canon))) {
      await maybeInjectAsyncToctouPause(canon);
    }
    const res = await origFspWriteFile(p, data, options);
    if (!ignored) {
      appendEvent({ plane: "B", op: isAppend ? "append" : "write", path: canon, hasLock: isPathLocked(canon) });
    }
    if (!fromHarness) await pctYieldPromise("fs.promises.writeFile");
    return res;
  };

  const wrapFspRename = async function chronosFspRename(oldPath, newPath) {
    const fromHarness = PCT_ENABLED && isHarnessInternalCaller();
    const fromCanon = canonicalizePath(oldPath);
    const toCanon = canonicalizePath(newPath);
    if (!shouldIgnoreFsPath(toCanon)) {
      await maybeInjectAsyncToctouPause(toCanon);
    }
    const res = await origFspRename(oldPath, newPath);
    if (!shouldIgnoreFsPath(toCanon)) {
      appendEvent({
        plane: "B",
        op: "rename",
        from: fromCanon,
        path: toCanon,
        hasLock: isPathLocked(toCanon),
      });
    }
    if (!fromHarness) await pctYieldPromise("fs.promises.rename");
    return res;
  };

  const wrapFspUnlink = async function chronosFspUnlink(p) {
    const fromHarness = PCT_ENABLED && isHarnessInternalCaller();
    const canon = canonicalizePath(p);
    const res = await origFspUnlink(p);
    if (activeLockPaths.has(canon)) {
      recordLockRelease(canon);
    } else if (!shouldIgnoreFsPath(canon)) {
      appendEvent({ plane: "B", op: "unlink", path: canon });
    }
    if (!fromHarness) await pctYieldPromise("fs.promises.unlink");
    return res;
  };

  const wrapFspOpen = async function chronosFspOpen(p, flags, mode) {
    const handle = await origFspOpen(p, flags, mode);
    const canon = canonicalizePath(p);
    if (!shouldIgnoreFsPath(canon)) {
      if (isExclusiveOpenFlags(flags)) {
        recordLockAcquire(canon, handle?.fd ?? -1);
      } else if (isMutatingOpenFlags(flags)) {
        appendEvent({ plane: "B", op: "open_write", path: canon, hasLock: isPathLocked(canon) });
      }
    }
    return handle;
  };

  const wrapFspAppendFile = async function chronosFspAppendFile(p, data, options) {
    const fromHarness = PCT_ENABLED && isHarnessInternalCaller();
    const canon = canonicalizePath(p);
    const ignored = shouldIgnoreFsPath(canon);
    if (!ignored && recentReadPaths.has(canon)) {
      await maybeInjectAsyncToctouPause(canon);
    }
    const res = await origFspAppendFile(p, data, options);
    if (!ignored) {
      appendEvent({ plane: "B", op: "append", path: canon, hasLock: isPathLocked(canon) });
    }
    if (!fromHarness) await pctYieldPromise("fs.promises.appendFile");
    return res;
  };

  const wrapFspMkdir = async function chronosFspMkdir(p, options) {
    const fromHarness = PCT_ENABLED && isHarnessInternalCaller();
    const res = await origFspMkdir(p, options);
    const canon = canonicalizePath(p);
    if (!shouldIgnoreFsPath(canon)) {
      appendEvent({ plane: "B", op: "mkdir", path: canon });
    }
    if (!fromHarness) await pctYieldPromise("fs.promises.mkdir");
    return res;
  };

  const wrapFspRm = origFspRm
    ? async function chronosFspRm(p, options) {
        const fromHarness = PCT_ENABLED && isHarnessInternalCaller();
        const canon = canonicalizePath(p);
        const res = await origFspRm(p, options);
        if (!shouldIgnoreFsPath(canon)) {
          appendEvent({ plane: "B", op: "rm", path: canon });
        }
        if (!fromHarness) await pctYieldPromise("fs.promises.rm");
        return res;
      }
    : null;

  fsp.readFile = wrapFspReadFile;
  fsp.writeFile = wrapFspWriteFile;
  fsp.appendFile = wrapFspAppendFile;
  fsp.rename = wrapFspRename;
  fsp.unlink = wrapFspUnlink;
  fsp.mkdir = wrapFspMkdir;
  if (wrapFspRm) fsp.rm = wrapFspRm;
  fsp.open = wrapFspOpen;

  if (fs.promises) {
    fs.promises.readFile = wrapFspReadFile;
    fs.promises.writeFile = wrapFspWriteFile;
    fs.promises.appendFile = wrapFspAppendFile;
    fs.promises.rename = wrapFspRename;
    fs.promises.unlink = wrapFspUnlink;
    fs.promises.mkdir = wrapFspMkdir;
    if (wrapFspRm) fs.promises.rm = wrapFspRm;
    fs.promises.open = wrapFspOpen;
  }

  // Propagate patched CJS builtin bindings to ESM `import { ... } from "node:fs"` / "node:fs/promises".
  if (typeof nodeModule.syncBuiltinESMExports === "function") {
    try {
      nodeModule.syncBuiltinESMExports();
    } catch {}
  }
}
