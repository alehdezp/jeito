// Lazy read-only `node:sqlite` bridge connecting the V8 REPL worker directly to the session's
// `frames.sqlite` (and optional parent `frames.sqlite`) with 0 B idle IPC, identical tool-result
// decorators, synchronous `$frame(id)` resolution, and `[STALE: last.<tool> (... edited)]` checks.
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  attachSqlDecorator,
  decorateRawOutputResult,
  decorateToolResult,
  type DecorateToolOptions,
} from "./v8-tool-decorators.ts";
import type { ConfigCstSaveOptions } from "./v8-config-cst.ts";
import type { TraceResultLike } from "./v8-sql-engine.ts";

export const KNOWN_LAST_TOOLS = [
  "refs",
  "read",
  "grep",
  "diff",
  "docs_search",
  "web_fetch",
  "web_search",
  "find",
  "ls",
  "lsp_validate",
  "bash",
  "codemode",
] as const;

interface RawFrameRow {
  canonical_id: string;
  aliases: string;
  kind: string;
  trust: string;
  storage: string;
  blob_path: string | null;
  external_path: string | null;
  snapshot_path: string | null;
  format: string;
  bytes: number;
  lines: number;
  created_at: string;
  created_ms: number;
  tool: string | null;
  slug: string | null;
  preview: string;
  truncated: number;
  is_error: number;
  cwd: string | null;
  meta_json: string;
  structured_json: string | null;
}

export interface V8FramesBridgeOptions {
  dbPath?: string;
  parentDbPath?: string;
  getCwd: () => string;
  isSecretPath?: (absPath: string) => boolean;
  getMutatedAtMs?: (absPath: string) => number | undefined;
  onStaleNotice?: (notice: string) => void;
  onToolValueResolved?: (key: string, value: unknown) => void;
  saveConfigFile?: (path: string, nextContent: string, opts?: ConfigCstSaveOptions, originalText?: string) => Promise<Record<string, unknown>>;
  getLatestTrace?: () => TraceResultLike | null | undefined;
  cloneToRealm?: <T>(value: T) => T;
}

function safeCanon(p: string): string {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function extractFilePrefixFromTarget(raw: string): string | undefined {
  const s = raw.trim();
  if (!s) return undefined;
  const dbl = s.indexOf("::");
  const head = dbl > 0 ? s.slice(0, dbl).trim() : s.split(/[:?#]/, 1)[0]!.trim();
  if (!head || /\s/.test(head)) return undefined;
  if (head.includes("/") || /\.[A-Za-z0-9]{1,8}$/.test(head)) return head;
  return undefined;
}

function collectReferencedPathsFromFrameValue(
  val: unknown,
  meta: Record<string, unknown> | undefined,
): string[] {
  const out = new Set<string>();
  const add = (p: unknown) => {
    if (typeof p !== "string") return;
    const clean = extractFilePrefixFromTarget(p);
    if (clean) out.add(clean);
  };
  if (meta && meta.fileHashes && typeof meta.fileHashes === "object") {
    for (const k of Object.keys(meta.fileHashes as Record<string, unknown>)) add(k);
  }
  if (!val || typeof val !== "object") return [...out];
  const rec = val as Record<string, unknown>;
  add(rec.path);
  add(rec.target);
  if (Array.isArray(rec.files)) {
    for (const f of rec.files) {
      if (typeof f === "string") add(f);
      else if (f && typeof f === "object") add((f as Record<string, unknown>).path);
    }
  }
  if (Array.isArray(rec.matches)) {
    for (const m of rec.matches.slice(0, 25)) {
      if (m && typeof m === "object") add((m as Record<string, unknown>).path);
    }
  }
  if (Array.isArray(rec.hits)) {
    for (const h of rec.hits.slice(0, 25)) {
      if (h && typeof h === "object") add((h as Record<string, unknown>).path);
    }
  }
  for (const secKey of ["callers", "imports", "docs", "coupled"]) {
    const sec = rec[secKey];
    const items = sec && typeof sec === "object" && Array.isArray((sec as Record<string, unknown>).items)
      ? ((sec as Record<string, unknown>).items as unknown[])
      : [];
    for (const item of items.slice(0, 25)) {
      if (item && typeof item === "object") add((item as Record<string, unknown>).path);
    }
  }
  return [...out];
}

function attachNonEnum(target: unknown, key: string, value: unknown): void {
  if (!target || typeof target !== "object") return;
  try {
    Object.defineProperty(target, key, {
      value,
      enumerable: false,
      configurable: true,
      writable: true,
    });
  } catch {}
}

export class V8FramesBridge {
  private dbPath?: string;
  private parentDbPath?: string;
  private db: DatabaseSync | null = null;
  private parentDb: DatabaseSync | null = null;
  private discoveredParentDbPath?: string;
  private snapshotMaxRowId?: number;
  private readonly inCellTools = new Set<string>();
  private readonly emittedSiblingNotices = new Set<string>();
  private readonly opts: V8FramesBridgeOptions;

  constructor(opts: V8FramesBridgeOptions) {
    this.opts = opts;
    this.dbPath = opts.dbPath ? resolve(opts.dbPath) : undefined;
    this.parentDbPath = opts.parentDbPath ? resolve(opts.parentDbPath) : undefined;
  }

  configurePaths(dbPath?: string, parentDbPath?: string): void {
    const nextDb = dbPath ? resolve(dbPath) : undefined;
    const nextParent = parentDbPath ? resolve(parentDbPath) : undefined;
    if (nextDb && nextDb !== this.dbPath) {
      if (this.db) {
        try { this.db.close(); } catch {}
        this.db = null;
      }
      this.dbPath = nextDb;
      this.discoveredParentDbPath = undefined;
    }
    if (nextParent && nextParent !== this.parentDbPath) {
      if (this.parentDb) {
        try { this.parentDb.close(); } catch {}
        this.parentDb = null;
      }
      this.parentDbPath = nextParent;
    }
  }

  getPaths(): { dbPath?: string; parentDbPath?: string } {
    return {
      dbPath: this.dbPath,
      parentDbPath: this.parentDbPath || this.discoveredParentDbPath,
    };
  }

  setSaveConfigFile(fn?: V8FramesBridgeOptions["saveConfigFile"]): void {
    this.opts.saveConfigFile = fn;
  }

  /** Pin `last.<tool>` queries to frames committed before the current parallel turn started. */
  beginEvalSnapshot(snapshotMaxRowId?: number): void {
    this.snapshotMaxRowId = typeof snapshotMaxRowId === "number" && Number.isFinite(snapshotMaxRowId) && snapshotMaxRowId >= 0
      ? Math.floor(snapshotMaxRowId)
      : undefined;
    this.inCellTools.clear();
    this.emittedSiblingNotices.clear();
  }

  /** Allow sequential calls executed INSIDE the active codemode cell to advance `last.<tool>`. */
  markInCellToolCompleted(toolName: string): void {
    const clean = String(toolName || "").replace(/^tools\./, "").trim();
    if (clean) this.inCellTools.add(clean);
  }

  close(): void {
    if (this.db) {
      try { this.db.close(); } catch {}
      this.db = null;
    }
    if (this.parentDb) {
      try { this.parentDb.close(); } catch {}
      this.parentDb = null;
    }
  }

  private openReadOnly(filePath: string): DatabaseSync | null {
    if (!filePath || !existsSync(filePath)) return null;
    try {
      const conn = new DatabaseSync(filePath, { open: true, readOnly: true });
      try {
        conn.exec("PRAGMA busy_timeout = 2000;");
      } catch {}
      return conn;
    } catch {
      return null;
    }
  }

  private getDb(): DatabaseSync | null {
    if (this.db) return this.db;
    if (!this.dbPath) return null;
    this.db = this.openReadOnly(this.dbPath);
    return this.db;
  }

  private getParentDb(): DatabaseSync | null {
    if (this.parentDb) return this.parentDb;
    let target = this.parentDbPath || this.discoveredParentDbPath;
    if (!target) {
      const selfDb = this.getDb();
      if (selfDb && this.dbPath) {
        try {
          const row = selfDb
            .prepare("SELECT value FROM meta WHERE key = 'parentSessionId' LIMIT 1")
            .get() as { value?: string } | undefined;
          if (row?.value) {
            const framesRoot = dirname(dirname(this.dbPath));
            const candidate = join(framesRoot, row.value, "frames.sqlite");
            if (existsSync(candidate)) {
              this.discoveredParentDbPath = candidate;
              target = candidate;
            }
          }
        } catch {}
      }
    }
    if (!target) return null;
    this.parentDb = this.openReadOnly(target);
    return this.parentDb;
  }

  private buildDecorateOpts(frameCwd?: string | null): DecorateToolOptions {
    const cwd = (frameCwd && existsSync(frameCwd) ? frameCwd : undefined) || this.opts.getCwd();
    return {
      cwd,
      framesDbPath: this.dbPath,
      parentFramesDbPath: this.parentDbPath || this.discoveredParentDbPath,
      isSecretPath: this.opts.isSecretPath,
      saveConfigFile: this.opts.saveConfigFile,
      getLatestTrace: this.opts.getLatestTrace,
      cloneToRealm: this.opts.cloneToRealm,
      readDiskFile: (rawPath: string) => {
        const abs = isAbsolute(rawPath) ? rawPath : resolve(cwd, rawPath);
        if (this.opts.isSecretPath?.(abs)) return undefined;
        try {
          if (existsSync(abs)) return readFileSync(abs, "utf8");
        } catch {}
        return undefined;
      },
    };
  }

  private parseRowMeta(row: RawFrameRow): Record<string, unknown> {
    if (!row.meta_json) return {};
    try {
      const parsed = JSON.parse(row.meta_json);
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }

  private readRawTextFromRow(row: RawFrameRow): string | undefined {
    const candidates = [row.blob_path, row.external_path, row.snapshot_path];
    for (const p of candidates) {
      if (typeof p === "string" && p && existsSync(p)) {
        try {
          return readFileSync(p, "utf8");
        } catch {}
      }
    }
    return row.preview || undefined;
  }

  private checkStaleness(
    val: unknown,
    row: RawFrameRow,
    meta: Record<string, unknown>,
    labelForNotice?: string,
  ): { stale: boolean; staleFiles: string[] } {
    const cwd = (row.cwd && existsSync(row.cwd) ? row.cwd : undefined) || this.opts.getCwd();
    const refs = collectReferencedPathsFromFrameValue(val, meta);
    const staleFiles: string[] = [];
    const createdMs = Number(row.created_ms || 0);
    for (const rawPath of refs) {
      const abs = isAbsolute(rawPath) ? rawPath : resolve(cwd, rawPath);
      const canon = safeCanon(abs);
      if (this.opts.isSecretPath?.(canon)) continue;
      const mutatedAt = this.opts.getMutatedAtMs?.(canon);
      let isStale = Boolean(mutatedAt && mutatedAt >= createdMs);
      if (!isStale && createdMs > 0) {
        try {
          const st = statSync(canon);
          if (st.mtimeMs > createdMs + 5) {
            isStale = true;
          }
        } catch {
          // File deleted since frame
          if (existsSync(cwd)) isStale = true;
        }
      }
      if (isStale) {
        const display = isAbsolute(rawPath) ? relative(cwd, abs).replace(/\\/g, "/") || rawPath : rawPath;
        staleFiles.push(display);
      }
    }
    const stale = staleFiles.length > 0;
    if (stale && labelForNotice && this.opts.onStaleNotice) {
      const shown = staleFiles.slice(0, 3).join(", ");
      const suffix = staleFiles.length > 3 ? ` +${staleFiles.length - 3} more` : "";
      this.opts.onStaleNotice(`[stale-frame: ${labelForNotice} (${shown}${suffix} edited) (note: await import() auto-reloads fresh disk bytes)]`);
    }
    return { stale, staleFiles };
  }

  private hydrateRow(row: RawFrameRow, opts?: { emitStaleLabel?: string }): unknown {
    if (row.storage === "tombstone") {
      throw new Error(`Refused to read secret tombstone frame: ${row.canonical_id}`);
    }
    const meta = this.parseRowMeta(row);
    const toolName = String(row.tool || row.kind || "");
    const decOpts = this.buildDecorateOpts(row.cwd);

    let structured: unknown = undefined;
    let hasStructured = false;

    const structuredBlobPath = typeof meta.structuredBlobPath === "string" ? meta.structuredBlobPath : undefined;
    if (structuredBlobPath && existsSync(structuredBlobPath)) {
      try {
        structured = JSON.parse(readFileSync(structuredBlobPath, "utf8"));
        hasStructured = true;
      } catch {}
    }
    if (!hasStructured && typeof row.structured_json === "string" && row.structured_json.length > 0) {
      try {
        structured = JSON.parse(row.structured_json);
        hasStructured = true;
      } catch {}
    }
    if (!hasStructured) {
      const rawText = this.readRawTextFromRow(row);
      if (typeof rawText === "string") {
        const trimmed = rawText.trim();
        if (row.format === "json" || trimmed.startsWith("{") || trimmed.startsWith("[")) {
          try {
            structured = JSON.parse(trimmed);
            hasStructured = true;
          } catch {}
        }
        if (!hasStructured) {
          const obj: Record<string, unknown> = {
            ok: !row.is_error,
            id: row.canonical_id,
            tool: toolName,
            kind: row.kind,
            text: rawText,
            ...(row.blob_path ? { blobPath: row.blob_path } : {}),
            ...(row.external_path ? { externalPath: row.external_path } : {}),
            createdAt: row.created_at,
          };
          structured = decorateRawOutputResult(obj, () => this.readRawTextFromRow(row), decOpts);
          hasStructured = true;
        }
      }
    }

    if (!hasStructured) return undefined;

    let decorated = structured;
    if (decorated && typeof decorated === "object") {
      if (toolName === "bash" || toolName === "sh") {
        decorated = decorateRawOutputResult(decorated, () => {
          const rec = decorated as Record<string, unknown>;
          if (typeof rec.stdout === "string" && rec.stdout.length > 0) return rec.stdout;
          return this.readRawTextFromRow(row);
        }, decOpts);
      } else {
        decorated = decorateToolResult(toolName, decorated, decOpts);
      }
      attachSqlDecorator(decorated, decOpts);
      const { stale, staleFiles } = this.checkStaleness(decorated, row, meta, opts?.emitStaleLabel);
      attachNonEnum(decorated, "_frameId", row.canonical_id);
      attachNonEnum(decorated, "_tool", toolName);
      attachNonEnum(decorated, "_createdMs", row.created_ms);
      attachNonEnum(decorated, "stale", stale);
      if (staleFiles.length > 0) attachNonEnum(decorated, "_staleFiles", staleFiles);
    }

    return decorated;
  }

  private queryRowByHandle(db: DatabaseSync, handle: string): RawFrameRow | undefined {
    const clean = handle.trim();
    if (!clean) return undefined;
    // 1. Exact canonical_id match
    const exact = db
      .prepare("SELECT * FROM frames WHERE canonical_id = ? LIMIT 1")
      .get(clean) as RawFrameRow | undefined;
    if (exact) return exact;

    // 2. Alias match (e.g. `last:refs`, `sa:scout`, `cm:last`, `prompt:last`)
    const escaped = clean.replace(/["\\]/g, "\\$&");
    const likePattern = `%"${escaped}"%`;
    const candidates = db
      .prepare("SELECT * FROM frames WHERE aliases LIKE ? ORDER BY created_ms DESC, rowid DESC LIMIT 20")
      .all(likePattern) as unknown as RawFrameRow[];
    for (const row of candidates) {
      try {
        const aliases = JSON.parse(row.aliases);
        if (Array.isArray(aliases) && aliases.includes(clean)) return row;
      } catch {}
    }

    // 3. `last:<tool>` fallback to latest frame by `tool`
    if (clean.startsWith("last:")) {
      const tool = clean.slice(5).trim();
      if (tool) {
        return db
          .prepare("SELECT * FROM frames WHERE tool = ? AND storage != 'tombstone' ORDER BY created_ms DESC, rowid DESC LIMIT 1")
          .get(tool) as RawFrameRow | undefined;
      }
    }

    // 4. `sa:<slug>` fallback to latest subagent with that slug
    if (clean.startsWith("sa:")) {
      const slug = clean.slice(3).trim();
      if (slug === "last") {
        return db
          .prepare("SELECT * FROM frames WHERE kind = 'subagent' AND storage != 'tombstone' ORDER BY created_ms DESC, rowid DESC LIMIT 1")
          .get() as RawFrameRow | undefined;
      }
      if (slug) {
        return db
          .prepare("SELECT * FROM frames WHERE kind = 'subagent' AND slug = ? AND storage != 'tombstone' ORDER BY created_ms DESC, rowid DESC LIMIT 1")
          .get(slug) as RawFrameRow | undefined;
      }
    }

    // 5. `prompt:last`
    if (clean === "prompt:last") {
      return db
        .prepare("SELECT * FROM frames WHERE kind = 'prompt' AND storage != 'tombstone' ORDER BY created_ms DESC, rowid DESC LIMIT 1")
        .get() as RawFrameRow | undefined;
    }

    return undefined;
  }

  getLatestForTool(toolName: string): unknown {
    const clean = String(toolName || "").trim();
    if (!clean) return undefined;
    const db = this.getDb();
    let row: RawFrameRow | undefined;
    const pinnedMaxRowId = this.snapshotMaxRowId !== undefined && !this.inCellTools.has(clean)
      ? this.snapshotMaxRowId
      : undefined;
    if (db) {
      if (pinnedMaxRowId !== undefined) {
        row = db
          .prepare("SELECT * FROM frames WHERE tool = ? AND storage != 'tombstone' AND rowid <= ? ORDER BY created_ms DESC, rowid DESC LIMIT 1")
          .get(clean, pinnedMaxRowId) as RawFrameRow | undefined;
        const sibling = db
          .prepare("SELECT canonical_id FROM frames WHERE tool = ? AND storage != 'tombstone' AND rowid > ? ORDER BY created_ms DESC, rowid DESC LIMIT 1")
          .get(clean, pinnedMaxRowId) as { canonical_id?: string } | undefined;
        if (sibling?.canonical_id && !this.emittedSiblingNotices.has(clean)) {
          this.emittedSiblingNotices.add(clean);
          const note = row
            ? `[last.${clean} pinned to pre-turn frame ${row.canonical_id} — in-turn parallel sibling ${sibling.canonical_id} also ran; inspect via $frame("${sibling.canonical_id}")]`
            : `[last.${clean}: no pre-turn frame — in-turn parallel sibling ${sibling.canonical_id} ran; inspect via $frame("${sibling.canonical_id}")]`;
          this.opts.onStaleNotice?.(note);
        }
      } else {
        row = db
          .prepare("SELECT * FROM frames WHERE tool = ? AND storage != 'tombstone' ORDER BY created_ms DESC, rowid DESC LIMIT 1")
          .get(clean) as RawFrameRow | undefined;
        if (!row) {
          row = this.queryRowByHandle(db, `last:${clean}`);
        }
      }
    }
    if (!row) {
      const parentDb = this.getParentDb();
      if (parentDb) {
        row = parentDb
          .prepare("SELECT * FROM frames WHERE tool = ? AND storage != 'tombstone' ORDER BY created_ms DESC, rowid DESC LIMIT 1")
          .get(clean) as RawFrameRow | undefined;
      }
    }
    if (!row) return undefined;
    const hydrated = this.hydrateRow(row, { emitStaleLabel: `last.${clean}` });
    if (hydrated !== undefined) {
      this.opts.onToolValueResolved?.(`last.${clean}`, hydrated);
    }
    return hydrated;
  }

  getAllForTool(toolName: string): unknown[] {
    const clean = String(toolName || "").trim();
    if (!clean) return [];
    const db = this.getDb();
    if (!db) return [];
    const pinnedMaxRowId = this.snapshotMaxRowId !== undefined && !this.inCellTools.has(clean)
      ? this.snapshotMaxRowId
      : undefined;
    const rows = pinnedMaxRowId !== undefined
      ? (db
          .prepare("SELECT * FROM frames WHERE tool = ? AND storage != 'tombstone' AND rowid <= ? ORDER BY created_ms ASC, rowid ASC")
          .all(clean, pinnedMaxRowId) as unknown as RawFrameRow[])
      : (db
          .prepare("SELECT * FROM frames WHERE tool = ? AND storage != 'tombstone' ORDER BY created_ms ASC, rowid ASC")
          .all(clean) as unknown as RawFrameRow[]);
    const out: unknown[] = [];
    for (const row of rows) {
      try {
        const val = this.hydrateRow(row);
        if (val !== undefined) out.push(val);
      } catch {}
    }
    return out;
  }

  resolveFrameSync(handle: string): unknown {
    const raw = String(handle ?? "").trim();
    if (!raw) return undefined;
    if (raw.startsWith("parent:")) {
      const inner = raw.slice("parent:".length);
      const pDb = this.getParentDb();
      if (!pDb) return undefined;
      const row = this.queryRowByHandle(pDb, inner);
      return row ? this.hydrateRow(row) : undefined;
    }
    const db = this.getDb();
    if (db) {
      const row = this.queryRowByHandle(db, raw);
      if (row) return this.hydrateRow(row);
    }
    const pDb = this.getParentDb();
    if (pDb) {
      const row = this.queryRowByHandle(pDb, raw);
      if (row) return this.hydrateRow(row);
    }
    return undefined;
  }

  /** Hydrate structured JSON for a `SessionSnapshotPayload` run record (`s.last`, `s.runs`). */
  hydrateRunStructured(rawRun: Record<string, unknown>): unknown | undefined {
    const sBlob = typeof rawRun.structuredBlobPath === "string" ? rawRun.structuredBlobPath : undefined;
    if (sBlob && existsSync(sBlob)) {
      try {
        const parsed = JSON.parse(readFileSync(sBlob, "utf8"));
        const toolName = String(rawRun.tool ?? "");
        return toolName ? decorateToolResult(toolName, parsed, this.buildDecorateOpts()) : parsed;
      } catch {}
    }
    const frameId = typeof rawRun.frameId === "string" ? rawRun.frameId : undefined;
    if (frameId) {
      const db = this.getDb();
      if (db) {
        const row = db
          .prepare("SELECT * FROM frames WHERE canonical_id = ? LIMIT 1")
          .get(frameId) as RawFrameRow | undefined;
        if (row && row.storage !== "tombstone") {
          const meta = this.parseRowMeta(row);
          if (typeof meta.structuredBlobPath === "string" && existsSync(meta.structuredBlobPath)) {
            try {
              const parsed = JSON.parse(readFileSync(meta.structuredBlobPath, "utf8"));
              const toolName = String(row.tool || rawRun.tool || "");
              return toolName ? decorateToolResult(toolName, parsed, this.buildDecorateOpts(row.cwd)) : parsed;
            } catch {}
          }
          if (typeof row.structured_json === "string" && row.structured_json.length > 0) {
            try {
              const parsed = JSON.parse(row.structured_json);
              const toolName = String(row.tool || rawRun.tool || "");
              return toolName ? decorateToolResult(toolName, parsed, this.buildDecorateOpts(row.cwd)) : parsed;
            } catch {}
          }
        }
      }
    }
    return undefined;
  }

  /** Build the shadowable `last` global proxy for V8 REPL. */
  buildLastGlobal(): Record<string, unknown> {
    const bridge = this;
    const base: Record<string, unknown> = {
      all(toolName: string) {
        return bridge.getAllForTool(toolName);
      },
    };
    const RESERVED = new Set([
      "then", "catch", "finally", "toJSON", "valueOf", "toString",
      "constructor", "prototype", "__esModule", "$$typeof",
    ]);
    return new Proxy(base, {
      get(target, prop) {
        if (prop === "all") return target.all;
        if (prop === Symbol.toStringTag) return "jeito.last";
        if (typeof prop === "symbol") return undefined;
        if (RESERVED.has(prop)) {
          if (prop === "toString") return () => "[object jeito.last]";
          if (prop === "toJSON") {
            return () => {
              const snap: Record<string, string | null> = {};
              for (const t of KNOWN_LAST_TOOLS) {
                const v = bridge.getLatestForTool(t);
                snap[t] = v && typeof v === "object" && typeof (v as any)._frameId === "string"
                  ? (v as any)._frameId
                  : null;
              }
              return snap;
            };
          }
          if (prop === "valueOf") return () => target;
          if (prop === "constructor") return Object;
          return undefined;
        }
        return bridge.getLatestForTool(prop);
      },
      has(_target, prop) {
        if (prop === "all") return true;
        if (typeof prop !== "string") return false;
        return (KNOWN_LAST_TOOLS as readonly string[]).includes(prop) || bridge.getLatestForTool(prop) !== undefined;
      },
      ownKeys() {
        return ["all", ...KNOWN_LAST_TOOLS];
      },
      getOwnPropertyDescriptor(_target, prop) {
        if (prop === "all") {
          return { value: base.all, writable: true, enumerable: false, configurable: true };
        }
        if (typeof prop === "string" && (KNOWN_LAST_TOOLS as readonly string[]).includes(prop)) {
          return { value: bridge.getLatestForTool(prop), writable: true, enumerable: true, configurable: true };
        }
        return undefined;
      },
    });
  }
}
