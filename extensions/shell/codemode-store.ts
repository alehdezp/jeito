// Session-scoped persistent codemode state:
// - cm-store.json: 0o600 atomic KV store shared across QuickJS, Node 24, and Python 3
// - cm-cells.json: 0o600 atomic bounded cell history (<=50 cells, <=512 KB, monotonic nextCellNumber)
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { isDenylistedNotebookName } from "./codemode-precompile.ts";

export type CodemodeCellInterpreter = "quickjs" | "node" | "python3" | "v8";

export interface CodemodeCellRecord {
  id: string;
  code: string;
  interpreter: CodemodeCellInterpreter;
  cwd?: string;
  data?: Record<string, unknown>;
  ok?: boolean;
  updatedAt: number;
  clonedFrom?: string;
}

interface PersistedCellsFile {
  version: 1;
  nextCellNumber: number;
  cells: CodemodeCellRecord[];
}

export const SHARED_STORE_INLINE_ENTRY_MAX_BYTES = 64 * 1024;
export const SHARED_STORE_INLINE_TOTAL_MAX_BYTES = 128 * 1024;
export const CODEMODE_RETURN_STORE_MAX_BYTES = 256 * 1024;
export const CODEMODE_CELLS_MAX_COUNT = 50;
export const CODEMODE_CELLS_MAX_BYTES = 512 * 1024;
export const CODEMODE_CELL_NUMBER_MAX = 999_999_999;
export const CODEMODE_CELL_ID_RE = /^(?!cm-\d{10,}$)cm-[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const NOTEBOOK_STORE_KEY = "__jeito_nb__";
export const NOTEBOOK_INLINE_MAX_BYTES = 64 * 1024;
export const NOTEBOOK_SIDECAR_MAX_BYTES = 8 * 1024 * 1024;
export const NOTEBOOK_CARRY_WINDOW_CELLS = 3;
export const NOTEBOOK_MAX_RETAINED_CELLS = 16;
const NOTEBOOK_STALE_HASH_MAX_BYTES = 4 * 1024 * 1024;
const REPLAY_JOURNAL_ENTRY_MAX_BYTES = 256 * 1024;
const REPLAY_JOURNAL_TOTAL_MAX_BYTES = 2 * 1024 * 1024;

export interface NotebookReadCheck {
  absPath: string;
  mtimeMs: number;
  size: number;
  sha256?: string;
}

export type NotebookVarMeta =
  | { kind: "inline"; value: unknown; bytes: number; readCheck?: NotebookReadCheck }
  | { kind: "sidecar"; file: string; bytes: number; readCheck?: NotebookReadCheck }
  | { kind: "non_serializable"; typeName: string };

export interface NotebookCellRecord {
  cellId: string;
  projectRoot: string;
  startedAt: number;
  completedAt: number;
  vars: Record<string, NotebookVarMeta>;
}

export interface CarriedNotebookBinding {
  name: string;
  value: unknown;
  cellId: string;
  bytes: number;
  stale: boolean;
  sidecarFile?: string;
}

export function canonicalProjectRoot(cwd?: string): string {
  const abs = resolve(cwd || process.cwd());
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function stripReadSelectorPath(rawPath: string): string {
  const s = String(rawPath ?? "").trim();
  if (!s) return "";
  const stripped = s.replace(/:raw$/, "");
  const dbl = stripped.indexOf("::");
  if (dbl >= 0) return stripped.slice(0, dbl);
  const rangeMatch = /^(.*?):(?:\d+(?:(?:\.\.|-|\+)\d*|-)?)?(?:,.*)?$/.exec(stripped);
  if (rangeMatch && rangeMatch[1]) return rangeMatch[1];
  return stripped;
}

function captureReadCheck(value: unknown, projectRoot: string): NotebookReadCheck | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const rec = value as Record<string, unknown>;
  if (typeof rec.path !== "string" || !rec.path.trim() || typeof rec.hash !== "string" || !rec.hash.trim()) {
    return undefined;
  }
  const cleanPath = stripReadSelectorPath(rec.path);
  if (!cleanPath) return undefined;
  const absPath = isAbsolute(cleanPath) ? resolve(cleanPath) : resolve(projectRoot, cleanPath);
  try {
    const st = statSync(absPath);
    if (!st.isFile()) return undefined;
    let sha256: string | undefined;
    if (st.size <= NOTEBOOK_STALE_HASH_MAX_BYTES) {
      try {
        sha256 = createHash("sha256").update(readFileSync(absPath)).digest("hex");
      } catch {}
    }
    return { absPath, mtimeMs: st.mtimeMs, size: st.size, ...(sha256 ? { sha256 } : {}) };
  } catch {
    return undefined;
  }
}

function isReadCheckStale(check?: NotebookReadCheck): boolean {
  if (!check || !check.absPath) return false;
  try {
    const st = statSync(check.absPath);
    if (!st.isFile()) return true;
    if (st.size !== check.size) return true;
    if (st.mtimeMs !== check.mtimeMs) {
      if (check.sha256 && st.size <= NOTEBOOK_STALE_HASH_MAX_BYTES) {
        const cur = createHash("sha256").update(readFileSync(check.absPath)).digest("hex");
        return cur !== check.sha256;
      }
      return true;
    }
    if (check.sha256 && st.size <= NOTEBOOK_STALE_HASH_MAX_BYTES) {
      const cur = createHash("sha256").update(readFileSync(check.absPath)).digest("hex");
      if (cur !== check.sha256) return true;
    }
    return false;
  } catch {
    return true;
  }
}

function formatNotebookBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
  return `${Math.round(bytes / 1024)}KB`;
}

export function formatNotebookReceipt(bindings: CarriedNotebookBinding[]): string {
  if (bindings.length === 0) return "";
  const items = bindings.map((b) => {
    const sizePart = b.bytes >= 1024 ? `, ${formatNotebookBytes(b.bytes)}` : "";
    const stalePart = b.stale ? ` (stale: file modified since ${b.cellId})` : "";
    return `${b.name} (${b.cellId}${sizePart})${stalePart}`;
  });
  return `[notebook: carried { ${items.join(", ")} }]`;
}

const CELL_NUMBER_RE = /^cm-(\d+)$/;
const FILE_LOCK_BACKOFF_MS = 2;
const FILE_LOCK_TIMEOUT_MS = 3_000;
const FILE_LOCK_STALE_MS = 5_000;
const lockSleepView = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(lockSleepView, 0, 0, ms);
}

/**
 * Fast cross-process advisory lockfile (`<filePath>.lock`) using exclusive creation (`wx`),
 * 2ms Atomics.wait backoff up to 3,000ms, and stale-lock reaping when mtime > 5,000ms.
 */
export function withFileLock<T>(filePath: string, fn: () => T): T {
  const lockPath = `${filePath}.lock`;
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + FILE_LOCK_TIMEOUT_MS;
  let fd: number | null = null;
  while (fd === null) {
    try {
      fd = openSync(lockPath, "wx", 0o600);
    } catch (err: any) {
      if (err?.code !== "EEXIST") throw err;
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > FILE_LOCK_STALE_MS) {
          try { unlinkSync(lockPath); } catch {}
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring codemode lockfile ${lockPath} after ${FILE_LOCK_TIMEOUT_MS}ms`);
      }
      sleepSync(FILE_LOCK_BACKOFF_MS);
    }
  }
  try {
    return fn();
  } finally {
    try { closeSync(fd); } catch {}
    try { unlinkSync(lockPath); } catch {}
  }
}

/** Validate a codemode cell ID; rejects numeric cm-<digits> suffixes exceeding 9 digits (> 999_999_999). */
export function validateCellId(id: string): boolean {
  if (typeof id !== "string" || !CODEMODE_CELL_ID_RE.test(id)) return false;
  const m = CELL_NUMBER_RE.exec(id);
  if (m) {
    if (m[1]!.length > 9) return false;
    const n = Number(m[1]);
    if (!Number.isSafeInteger(n) || n > CODEMODE_CELL_NUMBER_MAX) return false;
  }
  return true;
}

function sanitizeKey(raw: string): string {
  const s = String(raw || "");
  const clean = s.replace(/[^A-Za-z0-9_-]/g, "_");
  if (!clean) return `sess_${randomUUID().slice(0, 12)}`;
  if (clean.length <= 64) return clean;
  const hash = createHash("sha256").update(s).digest("hex").slice(0, 12);
  return `${clean.slice(0, 51)}_${hash}`;
}

const mockSessionKeys = new WeakMap<object, string>();

/**
 * Resolve the private session state directory holding cm-store.json and cm-cells.json.
 * Precedence:
 *  1. ctx.sessionManager.getSessionId() (survives /reload across fresh ShellSession instances)
 *  2. session.root (isolated temp dir owned by a ShellSession without an external sessionId)
 *  3. explicit fallbackKey (survives adapter recreation when caller supplies sessionKey)
 *  4. stable per-mock-session WeakMap key (keeps multi-adapter mock tests coherent without cross-test leaks)
 *  5. "default"
 */
export function resolveCodemodeStateDir(
  session?: any,
  ctx?: any,
  fallbackKey?: string,
  options: { explicitFallbackKey?: boolean } = {},
): string {
  const sessionId = ctx?.sessionManager?.getSessionId?.() || session?.sessionId;
  if (typeof sessionId === "string" && sessionId.trim()) {
    return join(tmpdir(), "jeito-evidence", sanitizeKey(sessionId));
  }
  if (typeof session?.root === "string" && session.root) {
    return session.root;
  }
  if (options.explicitFallbackKey && typeof fallbackKey === "string" && fallbackKey.trim()) {
    return join(tmpdir(), "jeito-evidence", sanitizeKey(fallbackKey));
  }
  if (session && typeof session === "object") {
    let key = mockSessionKeys.get(session);
    if (!key) {
      key = `mock_${randomUUID().slice(0, 12)}`;
      mockSessionKeys.set(session, key);
    }
    return join(tmpdir(), "jeito-evidence", sanitizeKey(key));
  }
  return join(tmpdir(), "jeito-evidence", sanitizeKey(fallbackKey || "default"));
}

/** Serialize and validate a return value for automatic cm-N / _last persistence (<=256 KB UTF-8). */
export function normalizePersistableReturnValue(value: unknown): { ok: true; value: unknown } | { ok: false } {
  if (value === undefined) return { ok: false };
  try {
    const serialized = JSON.stringify(value);
    if (typeof serialized !== "string") return { ok: false };
    if (Buffer.byteLength(serialized, "utf8") > CODEMODE_RETURN_STORE_MAX_BYTES) return { ok: false };
    return { ok: true, value: JSON.parse(serialized) };
  } catch {
    return { ok: false };
  }
}

/** Parse clean JSON stdout/output into a persistable return value (<=256 KB UTF-8). */
export function tryParseJsonReturnValue(text: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return { ok: false };
  if (Buffer.byteLength(trimmed, "utf8") > CODEMODE_RETURN_STORE_MAX_BYTES) return { ok: false };
  const first = trimmed[0];
  if (first !== "{" && first !== "[" && first !== '"' && first !== "-" && !(first >= "0" && first <= "9") && trimmed !== "true" && trimmed !== "false" && trimmed !== "null") {
    return { ok: false };
  }
  try {
    const parsed = JSON.parse(trimmed);
    return normalizePersistableReturnValue(parsed);
  } catch {
    return { ok: false };
  }
}

/** Session-scoped 0o600 JSON KV store shared across QuickJS, Node 24, and Python 3. */
export class CodemodeSharedStore {
  readonly filePath: string;
  readonly dir: string;
  private entries: Record<string, unknown> = Object.create(null);
  private lastMtimeMs = -1;
  private lastSize = -1;
  private lastIno = -1;

  constructor(dir: string) {
    this.dir = dir;
    this.filePath = join(dir, "cm-store.json");
  }

  private ensureDir(): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }

  private syncFromDisk(force = false): void {
    if (!existsSync(this.filePath)) {
      this.entries = Object.create(null);
      this.lastMtimeMs = -1;
      this.lastSize = -1;
      this.lastIno = -1;
      return;
    }
    try {
      const st = statSync(this.filePath);
      if (!force && st.mtimeMs === this.lastMtimeMs && st.size === this.lastSize && st.ino === this.lastIno) return;
      const raw = readFileSync(this.filePath, "utf8");
      const parsed = raw.trim() ? JSON.parse(raw) : {};
      const next: Record<string, unknown> = Object.create(null);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) next[k] = v;
      }
      this.entries = next;
      this.lastMtimeMs = st.mtimeMs;
      this.lastSize = st.size;
      this.lastIno = st.ino;
    } catch {
      // Ignore transient parse/stat error; keep last known map.
    }
  }

  private persist(): void {
    this.ensureDir();
    const tmp = join(this.dir, `.cm-store-${randomUUID().slice(0, 8)}.tmp`);
    const plain: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(this.entries)) {
      if (v !== undefined) plain[k] = v;
    }
    try {
      writeFileSync(tmp, JSON.stringify(plain), { encoding: "utf8", mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, this.filePath);
    } catch (err) {
      try { unlinkSync(tmp); } catch {}
      throw err;
    }
    try {
      const st = statSync(this.filePath);
      this.lastMtimeMs = st.mtimeMs;
      this.lastSize = st.size;
      this.lastIno = st.ino;
    } catch {}
  }

  get(key: string): unknown {
    this.syncFromDisk();
    const k = String(key);
    return Object.prototype.hasOwnProperty.call(this.entries, k) ? this.entries[k] : undefined;
  }

  set(key: string, value: unknown): void {
    withFileLock(this.filePath, () => {
      this.syncFromDisk(true);
      const k = String(key);
      if (value === undefined) delete this.entries[k];
      else this.entries[k] = value;
      this.persist();
    });
  }

  setMany(record: Record<string, unknown>): void {
    if (!record || typeof record !== "object") return;
    withFileLock(this.filePath, () => {
      this.syncFromDisk(true);
      let changed = false;
      for (const [k, v] of Object.entries(record)) {
        if (v === undefined) delete this.entries[k];
        else this.entries[k] = v;
        changed = true;
      }
      if (changed) this.persist();
    });
  }

  /** Automatically persist a cell's JSON-serializable return value (<=256 KB) under both cellId and "_last". */
  persistReturnValue(cellId: string | undefined, value: unknown): boolean {
    const norm = normalizePersistableReturnValue(value);
    if (!norm.ok) return false;
    const batch: Record<string, unknown> = { _last: norm.value };
    if (typeof cellId === "string" && cellId) batch[cellId] = norm.value;
    this.setMany(batch);
    return true;
  }

  keys(): string[] {
    this.syncFromDisk();
    return Object.keys(this.entries).filter((k) => k !== NOTEBOOK_STORE_KEY);
  }

  /** Split entries into small inline values (for synchronous QuickJS load) and large keys (fetched via store.get). */
  snapshotForQuickJs(): { inline: Record<string, unknown>; largeKeys: string[] } {
    this.syncFromDisk();
    const inline: Record<string, unknown> = {};
    const largeKeys: string[] = [];
    let totalBytes = 0;
    for (const [k, v] of Object.entries(this.entries)) {
      if (k === NOTEBOOK_STORE_KEY) continue;
      let serialized = "";
      try {
        serialized = JSON.stringify(v) ?? "";
      } catch {
        continue;
      }
      const bytes = Buffer.byteLength(serialized, "utf8");
      if (bytes <= SHARED_STORE_INLINE_ENTRY_MAX_BYTES && totalBytes + bytes <= SHARED_STORE_INLINE_TOTAL_MAX_BYTES) {
        inline[k] = v;
        totalBytes += bytes;
      } else {
        largeKeys.push(k);
      }
    }
    return { inline, largeKeys };
  }

  private sidecarDir(): string {
    return join(this.dir, "nb-sidecars");
  }

  private resolveSafeSidecarPath(fileName: string): string | undefined {
    const clean = String(fileName ?? "").trim();
    if (!clean || clean.includes("/") || clean.includes("\\") || clean.includes("..")) return undefined;
    const root = resolve(this.sidecarDir());
    const target = resolve(root, clean);
    if (!target.startsWith(root + sep)) return undefined;
    return target;
  }

  /** Read a persisted notebook sidecar file (64 KB .. 8 MB) back into its exact native string/JSON value. */
  readNotebookSidecar(fileName: string): { ok: true; value: unknown } | { ok: false; error: string } {
    const target = this.resolveSafeSidecarPath(fileName);
    if (!target) return { ok: false, error: `Invalid notebook sidecar file '${fileName}'` };
    if (!existsSync(target)) return { ok: false, error: `Missing notebook sidecar file '${fileName}'` };
    try {
      const raw = readFileSync(target, "utf8");
      return { ok: true, value: JSON.parse(raw) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** List persisted completed notebook cell records (newest last). */
  getNotebookCells(): NotebookCellRecord[] {
    this.syncFromDisk();
    const raw = this.entries[NOTEBOOK_STORE_KEY];
    if (!Array.isArray(raw)) return [];
    return raw.filter((r: any) => r && typeof r === "object" && typeof r.cellId === "string") as NotebookCellRecord[];
  }

  /** Persist top-level & mutated notebook variables for a completed cell (<=64KB inline, 64KB..8MB sidecar). */
  recordNotebookCell(opts: {
    cellId: string;
    projectRoot: string;
    startedAt: number;
    completedAt: number;
    rawVars: Record<string, unknown>;
  }): void {
    if (!opts.cellId || !opts.rawVars || typeof opts.rawVars !== "object") return;
    const canonicalRoot = canonicalProjectRoot(opts.projectRoot);
    const vars: Record<string, NotebookVarMeta> = {};
    const newSidecars: Array<{ file: string; payload: string }> = [];

    for (const [name, val] of Object.entries(opts.rawVars)) {
      if (isDenylistedNotebookName(name)) continue;
      if (val === undefined) continue;
      if (val && typeof val === "object" && !Array.isArray(val) && (val as any).__nbNonSerializable === true) {
        vars[name] = {
          kind: "non_serializable",
          typeName: String((val as any).typeName || "Object"),
        };
        continue;
      }
      if (typeof val === "function") {
        vars[name] = { kind: "non_serializable", typeName: "Function" };
        continue;
      }
      if (val && typeof val === "object" && typeof (val as any).then === "function") {
        vars[name] = { kind: "non_serializable", typeName: "Promise" };
        continue;
      }
      let serialized: string | undefined;
      try {
        serialized = JSON.stringify(val);
      } catch {
        const typeName = (val && typeof val === "object" && (val as any).constructor?.name) ? String((val as any).constructor.name) : typeof val;
        vars[name] = { kind: "non_serializable", typeName };
        continue;
      }
      if (typeof serialized !== "string") continue;
      const bytes = Buffer.byteLength(serialized, "utf8");
      if (bytes > NOTEBOOK_SIDECAR_MAX_BYTES) {
        vars[name] = { kind: "non_serializable", typeName: "OversizedValue" };
        continue;
      }
      const readCheck = captureReadCheck(val, canonicalRoot);
      if (bytes <= NOTEBOOK_INLINE_MAX_BYTES) {
        vars[name] = {
          kind: "inline",
          value: JSON.parse(serialized),
          bytes,
          ...(readCheck ? { readCheck } : {}),
        };
      } else {
        const safeCell = opts.cellId.replace(/[^A-Za-z0-9_-]/g, "_");
        const safeVar = name.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 32);
        const hash8 = createHash("sha256").update(serialized, "utf8").digest("hex").slice(0, 8);
        const file = `${safeCell}-${safeVar}-${hash8}.json`;
        newSidecars.push({ file, payload: serialized });
        vars[name] = {
          kind: "sidecar",
          file,
          bytes,
          ...(readCheck ? { readCheck } : {}),
        };
      }
    }

    if (Object.keys(vars).length === 0) return;

    withFileLock(this.filePath, () => {
      if (newSidecars.length > 0) {
        const sDir = this.sidecarDir();
        mkdirSync(sDir, { recursive: true, mode: 0o700 });
        for (const sc of newSidecars) {
          const target = this.resolveSafeSidecarPath(sc.file);
          if (!target) continue;
          const tmp = join(sDir, `.nb-${randomUUID().slice(0, 8)}.tmp`);
          try {
            writeFileSync(tmp, sc.payload, { encoding: "utf8", mode: 0o600 });
            chmodSync(tmp, 0o600);
            renameSync(tmp, target);
          } catch {
            try { unlinkSync(tmp); } catch {}
          }
        }
      }

      this.syncFromDisk(true);
      const existing = Array.isArray(this.entries[NOTEBOOK_STORE_KEY])
        ? (this.entries[NOTEBOOK_STORE_KEY] as NotebookCellRecord[]).filter((r) => r && typeof r === "object" && typeof r.cellId === "string")
        : [];
      const record: NotebookCellRecord = {
        cellId: opts.cellId,
        projectRoot: canonicalRoot,
        startedAt: opts.startedAt,
        completedAt: opts.completedAt,
        vars,
      };
      const filtered = existing.filter((r) => !(r.cellId === opts.cellId && r.projectRoot === canonicalRoot));
      filtered.push(record);
      while (filtered.length > NOTEBOOK_MAX_RETAINED_CELLS) {
        filtered.shift();
      }
      this.entries[NOTEBOOK_STORE_KEY] = filtered;
      this.persist();

      // Reap unreferenced sidecars older than 60s so concurrent actors' fresh sidecars are never unlinked
      const referenced = new Set<string>();
      for (const rec of filtered) {
        for (const meta of Object.values(rec.vars ?? {})) {
          if (meta && meta.kind === "sidecar" && typeof meta.file === "string") {
            referenced.add(meta.file);
          }
        }
      }
      const sDir = this.sidecarDir();
      if (existsSync(sDir)) {
        const nowMs = Date.now();
        try {
          for (const f of readdirSync(sDir)) {
            if (f.endsWith(".json") && !referenced.has(f)) {
              const fullPath = join(sDir, f);
              try {
                const st = statSync(fullPath);
                if (nowMs - st.mtimeMs < 60_000) continue;
                unlinkSync(fullPath);
              } catch {}
            }
          }
        } catch {}
      }
    });
  }

  /**
   * Resolve type-transparent carry-forward bindings for a new cell from the last <=3 completed cells
   * in the same canonical projectRoot whose `completedAt <= startedAt` (parallel-race guard!).
   */
  resolveCarryForward(opts: {
    projectRoot: string;
    startedAt: number;
    freeIdentifiers: string[];
  }): { bindings: CarriedNotebookBinding[]; receiptLine: string } {
    if (!Array.isArray(opts.freeIdentifiers) || opts.freeIdentifiers.length === 0) {
      return { bindings: [], receiptLine: "" };
    }
    const wanted = new Set(opts.freeIdentifiers.filter((id) => !isDenylistedNotebookName(id)));
    if (wanted.size === 0) return { bindings: [], receiptLine: "" };

    const canonicalRoot = canonicalProjectRoot(opts.projectRoot);
    const allCells = this.getNotebookCells();
    const eligible = allCells
      .filter((c) => c.projectRoot === canonicalRoot && typeof c.completedAt === "number" && c.completedAt <= opts.startedAt)
      .slice(-NOTEBOOK_CARRY_WINDOW_CELLS);

    if (eligible.length === 0) return { bindings: [], receiptLine: "" };

    const resolved = new Map<string, CarriedNotebookBinding>();
    // Walk newest-to-oldest so latest completed value wins.
    for (let i = eligible.length - 1; i >= 0; i--) {
      const cell = eligible[i]!;
      for (const [name, meta] of Object.entries(cell.vars ?? {})) {
        if (!wanted.has(name) || resolved.has(name)) continue;
        if (!meta || meta.kind === "non_serializable") continue;
        if (meta.kind === "inline") {
          resolved.set(name, {
            name,
            value: meta.value,
            cellId: cell.cellId,
            bytes: meta.bytes,
            stale: isReadCheckStale(meta.readCheck),
          });
        } else if (meta.kind === "sidecar") {
          const hydrated = this.readNotebookSidecar(meta.file);
          if (!hydrated.ok) continue;
          resolved.set(name, {
            name,
            value: hydrated.value,
            cellId: cell.cellId,
            bytes: meta.bytes,
            stale: isReadCheckStale(meta.readCheck),
            sidecarFile: meta.file,
          });
        }
      }
    }

    // Preserve deterministic order matching freeIdentifiers order in the cell.
    const bindings: CarriedNotebookBinding[] = [];
    for (const id of opts.freeIdentifiers) {
      const hit = resolved.get(id);
      if (hit) bindings.push(hit);
    }
    return { bindings, receiptLine: formatNotebookReceipt(bindings) };
  }

  /** Return all eligible non-expired carry-forward binding names from the last <=3 completed cells for a projectRoot. */
  listEligibleCarryForwardNames(opts: { projectRoot: string; startedAt: number }): string[] {
    const canonicalRoot = canonicalProjectRoot(opts.projectRoot);
    const eligible = this.getNotebookCells()
      .filter((c) => c.projectRoot === canonicalRoot && typeof c.completedAt === "number" && c.completedAt <= opts.startedAt)
      .slice(-NOTEBOOK_CARRY_WINDOW_CELLS);
    const names: string[] = [];
    const seen = new Set<string>();
    for (let i = eligible.length - 1; i >= 0; i--) {
      const cell = eligible[i]!;
      for (const [name, meta] of Object.entries(cell.vars ?? {})) {
        if (seen.has(name) || isDenylistedNotebookName(name)) continue;
        if (!meta || meta.kind === "non_serializable") continue;
        seen.add(name);
        names.push(name);
      }
    }
    return names;
  }
}

function normalizeInterpreter(value: unknown): CodemodeCellInterpreter {
  return value === "node" || value === "python3" || value === "v8" ? value : "quickjs";
}

function parseCellNumber(id: string): number {
  const m = CELL_NUMBER_RE.exec(id);
  if (!m || m[1]!.length > 9) return 0;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n >= 0 && n <= CODEMODE_CELL_NUMBER_MAX ? n : 0;
}

/** Session-scoped 0o600 bounded cm-N cell history persisted alongside cm-store.json. */
export class CodemodeCellStore {
  readonly filePath: string;
  private readonly dir: string;
  private nextCellNumber = 1;
  private cells: CodemodeCellRecord[] = [];
  private lastMtimeMs = -1;
  private lastSize = -1;
  private lastIno = -1;
  private readonly cellDataById = new Map<string, Record<string, unknown>>();

  constructor(dir: string) {
    this.dir = dir;
    this.filePath = join(dir, "cm-cells.json");
  }

  private ensureDir(): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }

  private syncFromDisk(force = false): void {
    if (!existsSync(this.filePath)) {
      this.nextCellNumber = 1;
      this.cells = [];
      this.lastMtimeMs = -1;
      this.lastSize = -1;
      this.lastIno = -1;
      return;
    }
    try {
      const st = statSync(this.filePath);
      if (!force && st.mtimeMs === this.lastMtimeMs && st.size === this.lastSize && st.ino === this.lastIno) return;
      const raw = readFileSync(this.filePath, "utf8");
      const parsed = raw.trim() ? JSON.parse(raw) : null;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const list = Array.isArray((parsed as any).cells) ? (parsed as any).cells : [];
        const loaded: CodemodeCellRecord[] = [];
        let maxNum = 0;
        for (const item of list) {
          if (!item || typeof item !== "object") continue;
          if (typeof item.id !== "string" || typeof item.code !== "string") continue;
          const recData = item.data && typeof item.data === "object" && !Array.isArray(item.data)
            ? (item.data as Record<string, unknown>)
            : undefined;
          const rec: CodemodeCellRecord = {
            id: item.id,
            code: item.code,
            interpreter: normalizeInterpreter(item.interpreter),
            ...(typeof item.cwd === "string" && item.cwd ? { cwd: item.cwd } : {}),
            ...(recData ? { data: recData } : {}),
            ...(typeof item.ok === "boolean" ? { ok: item.ok } : {}),
            updatedAt: typeof item.updatedAt === "number" && Number.isFinite(item.updatedAt) ? item.updatedAt : 0,
            ...(typeof item.clonedFrom === "string" && item.clonedFrom ? { clonedFrom: item.clonedFrom } : {}),
          };
          if (recData) this.cellDataById.set(rec.id, recData);
          loaded.push(rec);
          const n = parseCellNumber(rec.id);
          if (!rec.clonedFrom && Number.isSafeInteger(n) && n < CODEMODE_CELL_NUMBER_MAX && n > maxNum) maxNum = n;
        }
        const persistedNext = Number((parsed as any).nextCellNumber);
        const safePersisted =
          Number.isSafeInteger(persistedNext) &&
          persistedNext > maxNum &&
          persistedNext <= CODEMODE_CELL_NUMBER_MAX;
        this.nextCellNumber = safePersisted ? persistedNext : Math.min(CODEMODE_CELL_NUMBER_MAX, maxNum + 1);
        this.cells = loaded;
        this.lastMtimeMs = st.mtimeMs;
        this.lastSize = st.size;
        this.lastIno = st.ino;
      }
    } catch {
      // Ignore transient parse/stat error; keep last known state.
    }
  }

  private trimToBudget(): PersistedCellsFile {
    while (this.cells.length > CODEMODE_CELLS_MAX_COUNT) {
      const dropped = this.cells.shift();
      if (dropped) this.cellDataById.delete(dropped.id);
    }
    let payload: PersistedCellsFile = {
      version: 1,
      nextCellNumber: this.nextCellNumber,
      cells: this.cells,
    };
    let serialized = JSON.stringify(payload);
    if (Buffer.byteLength(serialized, "utf8") > CODEMODE_CELLS_MAX_BYTES) {
      for (let i = 0; i < this.cells.length - 1; i++) {
        if (this.cells[i]?.data) {
          const { data: _omitted, ...rest } = this.cells[i]!;
          this.cells[i] = rest;
          serialized = JSON.stringify(payload);
          if (Buffer.byteLength(serialized, "utf8") <= CODEMODE_CELLS_MAX_BYTES) break;
        }
      }
    }
    if (Buffer.byteLength(serialized, "utf8") > CODEMODE_CELLS_MAX_BYTES && this.cells.length > 0) {
      const lastIdx = this.cells.length - 1;
      if (this.cells[lastIdx]?.data) {
        const { data: _omitted, ...rest } = this.cells[lastIdx]!;
        this.cells[lastIdx] = rest;
        serialized = JSON.stringify(payload);
      }
    }
    while (this.cells.length > 0 && Buffer.byteLength(serialized, "utf8") > CODEMODE_CELLS_MAX_BYTES) {
      const dropped = this.cells.shift();
      if (dropped) this.cellDataById.delete(dropped.id);
      payload = { version: 1, nextCellNumber: this.nextCellNumber, cells: this.cells };
      serialized = JSON.stringify(payload);
    }
    return payload;
  }

  private persist(): void {
    this.ensureDir();
    const payload = this.trimToBudget();
    const serialized = JSON.stringify(payload);
    const tmp = join(this.dir, `.cm-cells-${randomUUID().slice(0, 8)}.tmp`);
    try {
      writeFileSync(tmp, serialized, { encoding: "utf8", mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, this.filePath);
    } catch (err) {
      try { unlinkSync(tmp); } catch {}
      throw err;
    }
    try {
      const st = statSync(this.filePath);
      this.lastMtimeMs = st.mtimeMs;
      this.lastSize = st.size;
      this.lastIno = st.ino;
    } catch {}
  }

  getNextCellNumber(): number {
    this.syncFromDisk();
    return this.nextCellNumber;
  }

  private hydrateRecord(rec: CodemodeCellRecord): CodemodeCellRecord {
    const data = rec.data ?? this.cellDataById.get(rec.id);
    return data ? { ...rec, data } : { ...rec };
  }

  get(id: string): CodemodeCellRecord | undefined {
    this.syncFromDisk();
    const found = this.cells.find((c) => c.id === id);
    return found ? this.hydrateRecord(found) : undefined;
  }

  list(): CodemodeCellRecord[] {
    this.syncFromDisk();
    return this.cells.map((c) => this.hydrateRecord(c));
  }

  /** Save a newly executed script under a monotonic cm-N id. */
  save(
    code: string,
    opts: {
      interpreter?: CodemodeCellInterpreter;
      cwd?: string;
      data?: Record<string, unknown>;
      ok?: boolean;
      isTakenId?: (id: string) => boolean;
    } = {},
  ): CodemodeCellRecord {
    return withFileLock(this.filePath, () => {
      this.syncFromDisk(true);
      if (!Number.isSafeInteger(this.nextCellNumber) || this.nextCellNumber < 1 || this.nextCellNumber > CODEMODE_CELL_NUMBER_MAX) {
        this.nextCellNumber = 1;
      }
      let spins = 0;
      const allocCandidate = (): string => {
        if (this.nextCellNumber > CODEMODE_CELL_NUMBER_MAX) this.nextCellNumber = 1;
        return `cm-${this.nextCellNumber++}`;
      };
      let candidate = allocCandidate();
      while ((this.cells.some((c) => c.id === candidate) || opts.isTakenId?.(candidate)) && spins < CODEMODE_CELLS_MAX_COUNT + 64) {
        candidate = allocCandidate();
        spins++;
      }
      const cleanData = opts.data && typeof opts.data === "object" && !Array.isArray(opts.data)
        ? opts.data
        : undefined;
      let inlineData: Record<string, unknown> | undefined;
      if (cleanData) {
        this.cellDataById.set(candidate, cleanData);
        try {
          if (Buffer.byteLength(JSON.stringify(cleanData), "utf8") <= 256 * 1024) {
            inlineData = cleanData;
          }
        } catch {}
      }
      const record: CodemodeCellRecord = {
        id: candidate,
        code,
        interpreter: normalizeInterpreter(opts.interpreter),
        ...(typeof opts.cwd === "string" && opts.cwd ? { cwd: opts.cwd } : {}),
        ...(inlineData ? { data: inlineData } : {}),
        ...(typeof opts.ok === "boolean" ? { ok: opts.ok } : {}),
        updatedAt: Date.now(),
      };
      this.cells.push(record);
      this.persist();
      return this.hydrateRecord(record);
    });
  }

  /** Record execution outcome (ok: true|false) on an existing cell without altering its code. */
  markOutcome(id: string, ok: boolean): void {
    withFileLock(this.filePath, () => {
      this.syncFromDisk(true);
      const idx = this.cells.findIndex((c) => c.id === id);
      if (idx < 0) return;
      this.cells[idx] = { ...this.cells[idx]!, ok, updatedAt: Date.now() };
      this.persist();
    });
  }

  /** Clone an existing cell to a new id (e.g. cm-3:cm-copy). */
  clone(
    fromId: string,
    toId: string,
    fallbackLookup?: (id: string) => CodemodeCellRecord | undefined,
  ): CodemodeCellRecord {
    if (!validateCellId(toId)) {
      throw new Error(`Invalid clone target ${toId}; use an id like cm-copy (numeric cm-N suffixes must be <= ${CODEMODE_CELL_NUMBER_MAX})`);
    }
    return withFileLock(this.filePath, () => {
      this.syncFromDisk(true);
      if (this.cells.some((c) => c.id === toId) || fallbackLookup?.(toId)) {
        throw new Error(`Clone target already exists: ${toId}`);
      }
      const source = this.cells.find((c) => c.id === fromId) ?? fallbackLookup?.(fromId);
      if (!source) {
        throw new Error(`Unknown codemode cell ${fromId}`);
      }
      const num = parseCellNumber(toId);
      if (Number.isSafeInteger(num) && num < CODEMODE_CELL_NUMBER_MAX && num >= this.nextCellNumber) {
        this.nextCellNumber = num + 1;
      }
      const sourceData = source.data ?? this.cellDataById.get(source.id);
      if (sourceData) this.cellDataById.set(toId, sourceData);
      const cloned: CodemodeCellRecord = {
        id: toId,
        code: source.code,
        interpreter: normalizeInterpreter(source.interpreter),
        ...(typeof source.cwd === "string" && source.cwd ? { cwd: source.cwd } : {}),
        ...(source.data ? { data: source.data } : {}),
        updatedAt: Date.now(),
        clonedFrom: fromId,
      };
      this.cells.push(cloned);
      this.persist();
      return this.hydrateRecord(cloned);
    });
  }
}


function cellLineCount(code: string): number {
  return String(code).split(/\r?\n/).length;
}

function cellPreview(code: string): string {
  const first = String(code)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0 && !l.startsWith("// @options:"));
  if (!first) return "(empty)";
  return first.length > 72 ? `${first.slice(0, 69)}…` : first;
}

function cellStatusText(ok: boolean | undefined): string {
  return ok === true ? "ok" : ok === false ? "failed" : "saved";
}

/** Compact single-line summary row: `id · interpreter · lines · status · 1-line preview`. */
export function formatCellSummaryLine(cell: CodemodeCellRecord): string {
  const lines = cellLineCount(cell.code);
  const from = cell.clonedFrom ? ` (from ${cell.clonedFrom})` : "";
  return `${cell.id}${from} · ${cell.interpreter} · ${lines} ${lines === 1 ? "line" : "lines"} · ${cellStatusText(cell.ok)} · ${cellPreview(cell.code)}`;
}

/** Compact table of saved cm-N cells for action:['list']. */
export function formatCellList(cells: CodemodeCellRecord[]): string {
  if (cells.length === 0) return "No saved codemode cells.";
  return cells.map(formatCellSummaryLine).join("\n");
}

/** Numbered 1..K source view for action:['show'] (ready for // @patch cm-N). */
export function formatCellShow(cell: CodemodeCellRecord, clonedFrom?: string): string {
  const lines = String(cell.code).split(/\r?\n/);
  const headerParts = [cell.interpreter, `${lines.length} ${lines.length === 1 ? "line" : "lines"}`, cellStatusText(cell.ok)];
  const prefix = clonedFrom ? `${cell.id} cloned from ${clonedFrom}\n` : "";
  const numbered = lines.map((line, idx) => `${idx + 1}: ${line}`).join("\n");
  return `${prefix}${cell.id} (${headerParts.join(" · ")})\n${numbered}`;
}

export interface ReplayJournalEntry {
  callIndex: number;
  toolName: string;
  argsHash: string;
  result: unknown;
}

function stableJsonStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined";
  if (Array.isArray(value)) return `[${value.map((v) => stableJsonStringify(v)).join(",")}]`;
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJsonStringify((value as Record<string, unknown>)[k])}`).join(",")}}`;
}

export function hashToolArgs(args: unknown): string {
  let canonical = "";
  try {
    canonical = stableJsonStringify(args ?? {});
  } catch {
    canonical = String(args);
  }
  return createHash("sha256").update(canonical, "utf8").digest("hex").slice(0, 16);
}

/** Durable per-cell read-only tool-call replay journal for `codemode({ id: "cm-N", action: ["run"], resume: true })`. */
export class CodemodeReplayJournal {
  readonly dir: string;

  constructor(stateDir: string) {
    this.dir = join(stateDir, "cm-journals");
  }

  private fileFor(cellId: string): string {
    const safe = String(cellId || "unknown").replace(/[^A-Za-z0-9._-]/g, "_");
    return join(this.dir, `${safe}.json`);
  }

  load(cellId: string): ReplayJournalEntry[] {
    const file = this.fileFor(cellId);
    if (!existsSync(file)) return [];
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      return Array.isArray(parsed) ? (parsed as ReplayJournalEntry[]) : [];
    } catch {
      return [];
    }
  }

  reset(cellId: string): void {
    const file = this.fileFor(cellId);
    if (!existsSync(file)) return;
    try { unlinkSync(file); } catch {}
  }

  lookup(cellId: string, callIndex: number, toolName: string, argsHash: string): { hit: true; result: unknown } | { hit: false } {
    const entries = this.load(cellId);
    const match = entries.find((e) => e.callIndex === callIndex && e.toolName === toolName && e.argsHash === argsHash);
    if (!match) return { hit: false };
    return { hit: true, result: match.result };
  }

  record(cellId: string, entry: ReplayJournalEntry): boolean {
    let serializedEntry: string;
    try {
      serializedEntry = JSON.stringify(entry);
      if (typeof serializedEntry !== "string" || Buffer.byteLength(serializedEntry, "utf8") > REPLAY_JOURNAL_ENTRY_MAX_BYTES) {
        return false;
      }
    } catch {
      return false;
    }
    const file = this.fileFor(cellId);
    return withFileLock(file, () => {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const entries = this.load(cellId);
      const idx = entries.findIndex((e) => e.callIndex === entry.callIndex);
      const cleanEntry = JSON.parse(serializedEntry) as ReplayJournalEntry;
      if (idx >= 0) entries[idx] = cleanEntry;
      else entries.push(cleanEntry);
      const payload = JSON.stringify(entries);
      if (Buffer.byteLength(payload, "utf8") > REPLAY_JOURNAL_TOTAL_MAX_BYTES) {
        return false;
      }
      const tmp = join(this.dir, `.jrn-${randomUUID().slice(0, 8)}.tmp`);
      try {
        writeFileSync(tmp, payload, { encoding: "utf8", mode: 0o600 });
        chmodSync(tmp, 0o600);
        renameSync(tmp, file);
        return true;
      } catch {
        try { unlinkSync(tmp); } catch {}
        return false;
      }
    });
  }
}

const sharedStoresByDir = new Map<string, CodemodeSharedStore>();
const cellStoresByDir = new Map<string, CodemodeCellStore>();
const journalsByDir = new Map<string, CodemodeReplayJournal>();

export function getSharedCodemodeStore(
  session?: any,
  ctx?: any,
  fallbackKey?: string,
  options: { explicitFallbackKey?: boolean } = {},
): CodemodeSharedStore {
  const dir = resolveCodemodeStateDir(session, ctx, fallbackKey, options);
  let store = sharedStoresByDir.get(dir);
  if (!store) {
    store = new CodemodeSharedStore(dir);
    sharedStoresByDir.set(dir, store);
  }
  return store;
}

export function getCodemodeCellStore(
  session?: any,
  ctx?: any,
  fallbackKey?: string,
  options: { explicitFallbackKey?: boolean } = {},
): CodemodeCellStore {
  const dir = resolveCodemodeStateDir(session, ctx, fallbackKey, options);
  let store = cellStoresByDir.get(dir);
  if (!store) {
    store = new CodemodeCellStore(dir);
    cellStoresByDir.set(dir, store);
  }
  return store;
}

export function getCodemodeReplayJournal(
  session?: any,
  ctx?: any,
  fallbackKey?: string,
  options: { explicitFallbackKey?: boolean } = {},
): CodemodeReplayJournal {
  const dir = resolveCodemodeStateDir(session, ctx, fallbackKey, options);
  let journal = journalsByDir.get(dir);
  if (!journal) {
    journal = new CodemodeReplayJournal(dir);
    journalsByDir.set(dir, journal);
  }
  return journal;
}
