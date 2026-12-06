// Relational SQL engine for V8 REPL (`sql(...)` & `res.sql(...)`).
// Backed by Node 24 built-in `node:sqlite` (`:memory:` + JSON1 + FTS5 + CTEs) + lazy `papaparse`
// with snapshot-safe read-only mounting of `pi-nav`'s `graph.sqlite` (`code_symbols`, `code_edges`,
// `code_contracts`) and `frames.sqlite` (`session_frames`), plus 1-line schema hints on SQL errors.
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const nodeRequire = createRequire(import.meta.url);

let cachedPapa: { parse: (input: string, config?: Record<string, unknown>) => { data: unknown[]; errors: unknown[] } } | null | undefined;
function loadPapaLazy(): typeof cachedPapa {
  if (cachedPapa !== undefined) return cachedPapa;
  try {
    const mod = nodeRequire("papaparse");
    cachedPapa = typeof mod?.parse === "function" ? mod : (typeof mod?.default?.parse === "function" ? mod.default : null);
  } catch {
    cachedPapa = null;
  }
  return cachedPapa;
}

export interface TraceResultLike {
  executedFiles?: Array<{
    path: string;
    functions?: Array<{ name: string; startLine: number; endLine: number; count: number }>;
  }>;
}

export interface SqlEngineContext {
  cwd: string;
  framesDbPath?: string;
  parentFramesDbPath?: string;
  graphDbPath?: string;
  isSecretPath?: (absPath: string) => boolean;
  readDiskFile?: (rawPath: string) => string | undefined;
  latestTrace?: TraceResultLike | null;
  getLatestTrace?: () => TraceResultLike | null | undefined;
}

export type SqlRow = Record<string, unknown>;
export type SqlResultRows = SqlRow[] & {
  readonly rows: SqlRow[];
  readonly columns: string[];
  readonly rowCount: number;
};

const ENVELOPE_ARRAY_KEYS = [
  "rows",
  "events",
  "items",
  "data",
  "records",
  "entries",
  "matches",
  "hits",
  "results",
  "commits",
  "files",
  "targets",
] as const;

const SYSTEM_TABLE_SCHEMAS: Record<string, string[]> = {
  code_symbols: ["file", "name", "kind", "qualified_name", "signature", "is_exported", "start_line", "end_line", "authority", "hub"],
  code_edges: ["source_file", "target_file", "target_symbol", "kind", "line", "col", "confidence", "source_id", "target_id"],
  code_contracts: ["source_file", "kind", "target_symbol", "line", "col", "source_id"],
  session_frames: ["canonical_id", "tool", "kind", "slug", "preview", "bytes", "lines", "format", "is_error", "cwd", "created_at", "created_ms", "aliases"],
  trace_calls: ["file", "name", "start_line", "end_line", "count", "is_dead"],
};

function quoteSqlIdent(name: string): string {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function splitLines(raw: string): string[] {
  if (!raw) return [];
  const parts = raw.replace(/\r\n/g, "\n").split("\n");
  if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  return parts;
}

function stripReadSelector(rawPath: string): { barePath: string; hasPartialSelector: boolean } {
  const s = rawPath.trim();
  const m = /^(.+?)(?::(\d+(?:\.\.|-|\+)\d*|::.+|:full|:raw))(?::raw)?$/i.exec(s);
  if (m && m[1]) {
    const sel = m[2] || "";
    const isFull = /^:?full$/i.test(sel) || /^:?raw$/i.test(sel);
    return { barePath: m[1], hasPartialSelector: !isFull };
  }
  const colonFull = /^(.+?):(?:full|raw)(?::raw)?$/i.exec(s);
  if (colonFull && colonFull[1]) {
    return { barePath: colonFull[1], hasPartialSelector: false };
  }
  return { barePath: s, hasPartialSelector: false };
}

function parseCsvOrTsvText(raw: string, pathHint = ""): unknown[] {
  const papa = loadPapaLazy();
  const isTsv = /\.tsv(?:[:?#]|$)/i.test(pathHint);
  if (papa) {
    const parsed = papa.parse(raw, {
      header: true,
      dynamicTyping: true,
      skipEmptyLines: "greedy",
      ...(isTsv ? { delimiter: "\t" } : {}),
    });
    if (Array.isArray(parsed.data)) {
      return parsed.data;
    }
  }
  // Minimal RFC-4180 fallback if papaparse is unavailable
  const delimiter = isTsv ? "\t" : ",";
  const lines = splitLines(raw).filter((l) => l.trim().length > 0);
  if (lines.length === 0) return [];
  const parseLine = (line: string): string[] => {
    const out: string[] = [];
    let cur = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (inQuotes) {
        if (ch === '"') {
          if (line[i + 1] === '"') {
            cur += '"';
            i++;
          } else {
            inQuotes = false;
          }
        } else {
          cur += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === delimiter) {
        out.push(cur);
        cur = "";
      } else {
        cur += ch;
      }
    }
    out.push(cur);
    return out;
  };
  const headers = parseLine(lines[0]!);
  return lines.slice(1).map((line) => {
    const vals = parseLine(line);
    const row: Record<string, unknown> = {};
    for (let i = 0; i < headers.length; i++) {
      const key = headers[i] || `col_${i}`;
      const rawVal = vals[i] ?? "";
      const num = Number(rawVal);
      row[key] = rawVal !== "" && Number.isFinite(num) && /^-?\d+(?:\.\d+)?$/.test(rawVal.trim())
        ? num
        : rawVal;
    }
    return row;
  });
}

function looksLikeDelimitedText(raw: string): boolean {
  const lines = splitLines(raw).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return false;
  const first = lines[0]!;
  if (first.trim().startsWith("{") || first.trim().startsWith("[") || first.trim().startsWith("<")) return false;
  return first.includes(",") || first.includes("\t");
}

function parseTextToRows(raw: string, pathHint = ""): unknown[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const lower = pathHint.toLowerCase();
  const isCsv = /\.(?:csv|tsv)(?:[:?#]|$)/.test(lower);
  const isJsonl = /\.(?:jsonl|ndjson)(?:[:?#]|$)/.test(lower);

  if (isCsv) {
    return parseCsvOrTsvText(raw, pathHint);
  }
  if (isJsonl) {
    try {
      return splitLines(trimmed)
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l));
    } catch {
      // fall through to JSON.parse
    }
  }
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      return unwrapParsedToRows(parsed);
    } catch {
      const nonEmpty = splitLines(trimmed).map((l) => l.trim()).filter(Boolean);
      if (nonEmpty.length >= 2) {
        try {
          return nonEmpty.map((l) => JSON.parse(l));
        } catch {}
      }
    }
  }
  if (looksLikeDelimitedText(raw)) {
    return parseCsvOrTsvText(raw, pathHint);
  }
  throw new SyntaxError(`sql(): unable to parse tabular JSON, JSONL, CSV, or TSV data${pathHint ? ` from '${pathHint}'` : ""}`);
}

function unwrapParsedToRows(parsed: unknown): unknown[] {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === "object") {
    const rec = parsed as Record<string, unknown>;
    for (const key of ENVELOPE_ARRAY_KEYS) {
      if (Array.isArray(rec[key])) return rec[key] as unknown[];
    }
    // Check if there is a single dominant array-of-objects property
    const arrayKeys = Object.keys(rec).filter((k) => Array.isArray(rec[k]));
    if (arrayKeys.length === 1) {
      return rec[arrayKeys[0]!] as unknown[];
    }
    return [rec];
  }
  if (parsed === null || parsed === undefined) return [];
  return [{ value: parsed }];
}

function readSafeFileText(rawPath: string, ctx: SqlEngineContext): string | undefined {
  const clean = rawPath.trim();
  if (!clean) return undefined;
  const abs = isAbsolute(clean) ? clean : resolve(ctx.cwd, clean);
  if (ctx.isSecretPath?.(abs)) {
    throw new Error(`Refused secret workspace path in sql(): ${rawPath}`);
  }
  if (typeof ctx.readDiskFile === "function") {
    const loaded = ctx.readDiskFile(clean);
    if (typeof loaded === "string") return loaded;
  }
  if (existsSync(abs)) {
    return readFileSync(abs, "utf8");
  }
  return undefined;
}

export function extractRowsFromSource(source: unknown, ctx: SqlEngineContext): unknown[] {
  if (source === null || source === undefined) return [];
  if (Array.isArray(source)) return source;
  if (typeof source === "string") {
    return parseTextToRows(source);
  }
  if (typeof source !== "object") {
    return [{ value: source }];
  }
  const rec = source as Record<string, unknown>;
  const pathHint = typeof rec.path === "string" ? rec.path : "";

  // Check if this is a `read()`, `$frame()`, `last.*`, or `ev_xxx` decorated result
  const looksLikeToolEnvelope =
    typeof rec.rawText === "string"
    || typeof rec.blobPath === "string"
    || typeof rec.externalPath === "string"
    || (typeof rec.path === "string" && (typeof rec.text === "string" || rec.summarized === true || rec.status === "summarized"));

  if (looksLikeToolEnvelope) {
    // 1. Prefer untruncated blob/external file for spilled/large frames
    for (const bp of [rec.blobPath, rec.externalPath]) {
      if (typeof bp === "string" && bp.trim() && existsSync(bp)) {
        const raw = readSafeFileText(bp, ctx);
        if (typeof raw === "string") {
          try {
            return parseTextToRows(raw, pathHint || bp);
          } catch {}
        }
      }
    }
    // 2. If summarized/clipped `read()`, read unclipped disk file
    const isSummarized =
      rec.summarized === true
      || rec.complete === false
      || rec.status === "summarized"
      || rec.truncated === true;
    if (isSummarized && pathHint) {
      const { barePath, hasPartialSelector } = stripReadSelector(pathHint);
      if (!hasPartialSelector && barePath) {
        const diskRaw = readSafeFileText(barePath, ctx);
        if (typeof diskRaw === "string") {
          return parseTextToRows(diskRaw, barePath);
        }
      }
    }
    // 3. Direct rawText
    if (typeof rec.rawText === "string" && rec.rawText.trim()) {
      try {
        return parseTextToRows(rec.rawText, pathHint);
      } catch (err) {
        if (pathHint) {
          const { barePath, hasPartialSelector } = stripReadSelector(pathHint);
          if (!hasPartialSelector && barePath) {
            const diskRaw = readSafeFileText(barePath, ctx);
            if (typeof diskRaw === "string" && diskRaw !== rec.rawText) {
              return parseTextToRows(diskRaw, barePath);
            }
          }
        }
        throw err;
      }
    }
    // 4. Fallback to disk file if text has line-numbered header `[path#HASH]`
    if (pathHint) {
      const { barePath, hasPartialSelector } = stripReadSelector(pathHint);
      if (!hasPartialSelector && barePath) {
        const diskRaw = readSafeFileText(barePath, ctx);
        if (typeof diskRaw === "string") {
          return parseTextToRows(diskRaw, barePath);
        }
      }
    }
    if (typeof rec.text === "string" && rec.text.trim()) {
      return parseTextToRows(rec.text, pathHint);
    }
  }

  // Regular structured object (or tool envelope like grep/refs/docs_search/ev_xxx JSON)
  for (const key of ENVELOPE_ARRAY_KEYS) {
    if (Array.isArray(rec[key])) return rec[key] as unknown[];
  }
  // Check nested `.items` on refs-style sections if top-level had no direct array
  for (const secKey of ["callers", "imports", "docs", "coupled"]) {
    const sec = rec[secKey];
    if (sec && typeof sec === "object" && !Array.isArray(sec) && Array.isArray((sec as Record<string, unknown>).items)) {
      return (sec as Record<string, unknown>).items as unknown[];
    }
  }
  return unwrapParsedToRows(rec);
}

type SqlColType = "INTEGER" | "REAL" | "TEXT";

interface LoadedTableSchema {
  name: string;
  aliasLabel?: string;
  columns: string[];
}

function toSqliteCell(val: unknown): string | number | null {
  if (val === null || val === undefined) return null;
  if (typeof val === "boolean") return val ? 1 : 0;
  if (typeof val === "number") {
    return Number.isFinite(val) ? val : null;
  }
  if (typeof val === "bigint") {
    return val >= BigInt(Number.MIN_SAFE_INTEGER) && val <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(val)
      : val.toString();
  }
  if (typeof val === "string") return val;
  try {
    return JSON.stringify(val);
  } catch {
    return String(val);
  }
}

function loadRowsIntoTable(
  db: DatabaseSync,
  tableName: string,
  rawRows: unknown[],
  aliasLabel?: string,
): LoadedTableSchema {
  const normalizedRows: Array<Record<string, unknown>> = rawRows.map((item) => {
    if (item && typeof item === "object" && !Array.isArray(item)) {
      return item as Record<string, unknown>;
    }
    return { value: item };
  });

  const colOrder: string[] = [];
  const colSet = new Set<string>();
  const colTypes = new Map<string, Set<"int" | "real" | "text">>();

  const sampleCap = Math.min(normalizedRows.length, 5000);
  for (let i = 0; i < normalizedRows.length; i++) {
    const row = normalizedRows[i]!;
    for (const [k, v] of Object.entries(row)) {
      if (!k || k === "_json") continue;
      if (!colSet.has(k)) {
        colSet.add(k);
        colOrder.push(k);
        colTypes.set(k, new Set());
      }
      if (i < sampleCap && v !== null && v !== undefined) {
        const set = colTypes.get(k)!;
        if (typeof v === "boolean") {
          set.add("int");
        } else if (typeof v === "number") {
          if (Number.isFinite(v)) {
            set.add(Number.isInteger(v) ? "int" : "real");
          }
        } else {
          set.add("text");
        }
      }
    }
  }

  const resolvedCols: Array<{ name: string; sqlType: SqlColType }> = colOrder.map((name) => {
    const seen = colTypes.get(name)!;
    let sqlType: SqlColType = "TEXT";
    if (seen.size === 1 && seen.has("int")) sqlType = "INTEGER";
    else if (seen.size > 0 && !seen.has("text")) sqlType = "REAL";
    return { name, sqlType };
  });

  const colDefs = [
    ...resolvedCols.map((c) => `${quoteSqlIdent(c.name)} ${c.sqlType}`),
    `"_json" TEXT`,
  ];
  const quotedTable = quoteSqlIdent(tableName);
  db.exec(`CREATE TABLE ${quotedTable} (${colDefs.join(", ")})`);

  if (normalizedRows.length > 0) {
    const placeholders = new Array(resolvedCols.length + 1).fill("?").join(", ");
    const insertCols = [...resolvedCols.map((c) => quoteSqlIdent(c.name)), `"_json"`].join(", ");
    const stmt = db.prepare(`INSERT INTO ${quotedTable} (${insertCols}) VALUES (${placeholders})`);
    db.exec("BEGIN");
    try {
      for (const row of normalizedRows) {
        const params: Array<string | number | null> = [];
        for (const col of resolvedCols) {
          params.push(toSqliteCell(row[col.name]));
        }
        let rawJson = "{}";
        try {
          rawJson = JSON.stringify(row);
        } catch {
          rawJson = "{}";
        }
        params.push(rawJson);
        stmt.run(...params);
      }
      db.exec("COMMIT");
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch {}
      throw err;
    }
  }

  return {
    name: tableName,
    ...(aliasLabel ? { aliasLabel } : {}),
    columns: [...colOrder, "_json"],
  };
}

// ============================================================================
// Snapshot-Safe `pi-nav` `graph.sqlite` & `frames.sqlite` Mounting
// ============================================================================

const PROJECT_ROOT_MARKERS = [
  ".pi-navigation.json",
  ".git",
  "package.json",
  "Cargo.toml",
  "pyproject.toml",
  "go.mod",
];

function canonicalizePathSafe(p: string): string {
  try {
    return realpathSync.native(resolve(p));
  } catch {
    return resolve(p);
  }
}

function computePiNavGraphDbPathForRoot(rootDir: string): string {
  const realRoot = canonicalizePathSafe(rootDir);
  const base = basename(realRoot).toLowerCase() || "workspace";
  let slug = "";
  let prevDash = false;
  for (const ch of base) {
    if (/[a-z0-9._-]/.test(ch)) {
      slug += ch;
      prevDash = false;
    } else if (!prevDash) {
      slug += "-";
      prevDash = true;
    }
  }
  slug = slug.replace(/^-+|-+$/g, "");
  if (!slug) slug = "workspace";
  else if (slug.length > 48) slug = slug.slice(0, 48);
  const hash12 = createHash("sha256").update(realRoot, "utf8").digest("hex").slice(0, 12);
  const navHome = (process.env.PI_NAVIGATION_HOME && process.env.PI_NAVIGATION_HOME.trim())
    ? resolve(process.env.PI_NAVIGATION_HOME.trim())
    : join(process.env.HOME?.trim() || homedir() || "/tmp", ".pi", "navigation");
  return join(navHome, "projects", `${slug}-${hash12}`, "graph.sqlite");
}

export function discoverPiNavGraphDbPath(cwd: string, explicitPath?: string): string | null {
  if (explicitPath && existsSync(explicitPath)) return explicitPath;
  const start = canonicalizePathSafe(cwd);
  // Check exact cwd first, then walk up to nearest root marker
  const direct = computePiNavGraphDbPathForRoot(start);
  if (existsSync(direct)) return direct;
  let cur = start;
  for (let depth = 0; depth < 12; depth++) {
    const parent = dirname(cur);
    if (PROJECT_ROOT_MARKERS.some((m) => existsSync(join(cur, m)))) {
      const candidate = computePiNavGraphDbPathForRoot(cur);
      if (existsSync(candidate)) return candidate;
    }
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function createEmptyGraphTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS code_symbols (
      file TEXT, name TEXT, kind TEXT, qualified_name TEXT, signature TEXT,
      is_exported INTEGER, start_line INTEGER, end_line INTEGER, authority REAL, hub REAL
    );
    CREATE TABLE IF NOT EXISTS code_edges (
      source_file TEXT, target_file TEXT, target_symbol TEXT, kind TEXT,
      line INTEGER, col INTEGER, confidence REAL, source_id TEXT, target_id TEXT
    );
    CREATE TABLE IF NOT EXISTS code_contracts (
      source_file TEXT, kind TEXT, target_symbol TEXT, line INTEGER, col INTEGER, source_id TEXT
    );
  `);
}

/**
 * Snapshot-safe loader for `pi-nav` `graph.sqlite`:
 * NEVER opens the live `graph.sqlite` file directly (which risks SIGBUS if `pi-nav`
 * holds an active mmap / `-shm` region). Copies `graph.sqlite` + `-wal` into a private
 * temp directory, queries rows into `:memory:`, and immediately deletes the temp snapshot.
 */
function mountGraphViewsSnapshotSafe(
  db: DatabaseSync,
  ctx: SqlEngineContext,
  schemas: LoadedTableSchema[],
): void {
  createEmptyGraphTables(db);
  schemas.push(
    { name: "code_symbols", columns: [...SYSTEM_TABLE_SCHEMAS.code_symbols!] },
    { name: "code_edges", columns: [...SYSTEM_TABLE_SCHEMAS.code_edges!] },
    { name: "code_contracts", columns: [...SYSTEM_TABLE_SCHEMAS.code_contracts!] },
  );

  const liveGraphPath = discoverPiNavGraphDbPath(ctx.cwd, ctx.graphDbPath);
  if (!liveGraphPath || !existsSync(liveGraphPath)) return;

  // Skip oversized snapshots (>256 MB) to keep query latency bounded
  try {
    const st = statSync(liveGraphPath);
    if (!st.isFile() || st.size > 256 * 1024 * 1024) return;
  } catch {
    return;
  }

  const snapDir = mkdtempSync(join(tmpdir(), "jeito-sql-graph-snap-"));
  const snapDbPath = join(snapDir, "graph.sqlite");
  let snapConn: DatabaseSync | null = null;
  try {
    copyFileSync(liveGraphPath, snapDbPath);
    const liveWal = `${liveGraphPath}-wal`;
    if (existsSync(liveWal)) {
      try {
        copyFileSync(liveWal, `${snapDbPath}-wal`);
      } catch {}
    }
    // Open private temp copy (never live path!) so SQLite replays WAL cleanly in isolation
    snapConn = new DatabaseSync(snapDbPath, { open: true });
    try { snapConn.exec("PRAGMA busy_timeout = 1000;"); } catch {}

    // Copy nodes -> code_symbols
    try {
      const nodes = snapConn.prepare(
        "SELECT file_path, name, kind, qualified_name, signature, is_exported, start_line, end_line, authority, hub FROM nodes",
      ).all() as Array<Record<string, unknown>>;
      if (nodes.length > 0) {
        const ins = db.prepare(
          "INSERT INTO code_symbols (file, name, kind, qualified_name, signature, is_exported, start_line, end_line, authority, hub) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        );
        db.exec("BEGIN");
        for (const n of nodes) {
          ins.run(
            toSqliteCell(n.file_path),
            toSqliteCell(n.name),
            toSqliteCell(n.kind),
            toSqliteCell(n.qualified_name),
            toSqliteCell(n.signature),
            toSqliteCell(n.is_exported),
            toSqliteCell(n.start_line),
            toSqliteCell(n.end_line),
            toSqliteCell(n.authority),
            toSqliteCell(n.hub),
          );
        }
        db.exec("COMMIT");
      }
    } catch {
      try { db.exec("ROLLBACK"); } catch {}
    }

    // Copy edges -> code_edges & code_contracts
    try {
      const edges = snapConn.prepare(
        "SELECT source_file, target_file, target_symbol, kind, line, col, confidence, source_id, target_id FROM edges",
      ).all() as Array<Record<string, unknown>>;
      if (edges.length > 0) {
        const insEdge = db.prepare(
          "INSERT INTO code_edges (source_file, target_file, target_symbol, kind, line, col, confidence, source_id, target_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        );
        const insContract = db.prepare(
          "INSERT INTO code_contracts (source_file, kind, target_symbol, line, col, source_id) VALUES (?, ?, ?, ?, ?, ?)",
        );
        db.exec("BEGIN");
        for (const e of edges) {
          insEdge.run(
            toSqliteCell(e.source_file),
            toSqliteCell(e.target_file),
            toSqliteCell(e.target_symbol),
            toSqliteCell(e.kind),
            toSqliteCell(e.line),
            toSqliteCell(e.col),
            toSqliteCell(e.confidence),
            toSqliteCell(e.source_id),
            toSqliteCell(e.target_id),
          );
          if (e.target_file === "@contract") {
            insContract.run(
              toSqliteCell(e.source_file),
              toSqliteCell(e.kind),
              toSqliteCell(e.target_symbol),
              toSqliteCell(e.line),
              toSqliteCell(e.col),
              toSqliteCell(e.source_id),
            );
          }
        }
        db.exec("COMMIT");
      }
    } catch {
      try { db.exec("ROLLBACK"); } catch {}
    }
  } catch {
    // Fail-open with empty tables if snapshot could not be opened
  } finally {
    if (snapConn) {
      try { snapConn.close(); } catch {}
    }
    try { rmSync(snapDir, { recursive: true, force: true }); } catch {}
  }
}

function mountSessionFramesReadOnly(
  db: DatabaseSync,
  ctx: SqlEngineContext,
  schemas: LoadedTableSchema[],
): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_frames (
      canonical_id TEXT, tool TEXT, kind TEXT, slug TEXT, preview TEXT,
      bytes INTEGER, lines INTEGER, format TEXT, is_error INTEGER,
      cwd TEXT, created_at TEXT, created_ms INTEGER, aliases TEXT
    );
  `);
  schemas.push({ name: "session_frames", columns: [...SYSTEM_TABLE_SCHEMAS.session_frames!] });

  const dbPaths = [ctx.framesDbPath, ctx.parentFramesDbPath].filter(
    (p): p is string => typeof p === "string" && p.trim().length > 0 && existsSync(p),
  );
  if (dbPaths.length === 0) return;

  const seenIds = new Set<string>();
  const ins = db.prepare(
    "INSERT INTO session_frames (canonical_id, tool, kind, slug, preview, bytes, lines, format, is_error, cwd, created_at, created_ms, aliases) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );

  for (const fp of dbPaths) {
    let roConn: DatabaseSync | null = null;
    try {
      roConn = new DatabaseSync(fp, { open: true, readOnly: true });
      try { roConn.exec("PRAGMA busy_timeout = 1000;"); } catch {}
      const rows = roConn.prepare(
        "SELECT canonical_id, tool, kind, slug, preview, bytes, lines, format, is_error, cwd, created_at, created_ms, aliases FROM frames WHERE storage != 'tombstone' ORDER BY created_ms ASC, rowid ASC",
      ).all() as Array<Record<string, unknown>>;
      if (rows.length > 0) {
        db.exec("BEGIN");
        for (const r of rows) {
          const cid = String(r.canonical_id ?? "");
          if (cid && seenIds.has(cid)) continue;
          if (cid) seenIds.add(cid);
          ins.run(
            toSqliteCell(r.canonical_id),
            toSqliteCell(r.tool),
            toSqliteCell(r.kind),
            toSqliteCell(r.slug),
            toSqliteCell(r.preview),
            toSqliteCell(r.bytes),
            toSqliteCell(r.lines),
            toSqliteCell(r.format),
            toSqliteCell(r.is_error),
            toSqliteCell(r.cwd),
            toSqliteCell(r.created_at),
            toSqliteCell(r.created_ms),
            toSqliteCell(r.aliases),
          );
        }
        db.exec("COMMIT");
      }
    } catch {
      try { db.exec("ROLLBACK"); } catch {}
    } finally {
      if (roConn) {
        try { roConn.close(); } catch {}
      }
    }
  }
}

function mountTraceCallsView(
  db: DatabaseSync,
  ctx: SqlEngineContext,
  schemas: LoadedTableSchema[],
): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS trace_calls (
      file TEXT, name TEXT, start_line INTEGER, end_line INTEGER, count INTEGER, is_dead INTEGER
    );
  `);
  schemas.push({ name: "trace_calls", columns: [...SYSTEM_TABLE_SCHEMAS.trace_calls!] });

  const traceRes = typeof ctx.getLatestTrace === "function" ? ctx.getLatestTrace() : ctx.latestTrace;
  const executedFiles = Array.isArray(traceRes?.executedFiles) ? traceRes.executedFiles : [];
  if (executedFiles.length === 0) return;

  const ins = db.prepare(
    "INSERT INTO trace_calls (file, name, start_line, end_line, count, is_dead) VALUES (?, ?, ?, ?, ?, ?)",
  );
  try {
    db.exec("BEGIN");
    for (const fileEntry of executedFiles) {
      const filePath = String(fileEntry?.path ?? "").trim();
      if (!filePath) continue;
      for (const fn of fileEntry.functions ?? []) {
        const count = Number(fn?.count ?? 0) || 0;
        ins.run(
          toSqliteCell(filePath),
          toSqliteCell(fn?.name ?? "<anonymous>"),
          toSqliteCell(Number(fn?.startLine ?? 1) || 1),
          toSqliteCell(Number(fn?.endLine ?? fn?.startLine ?? 1) || 1),
          toSqliteCell(count),
          count === 0 ? 1 : 0,
        );
      }
    }
    db.exec("COMMIT");
  } catch {
    try { db.exec("ROLLBACK"); } catch {}
  }
}

// ============================================================================
// Auto-Loading Single-Quoted File Literals (`FROM 'path/to/data.json'`)
// ============================================================================

const FILE_LITERAL_CLAUSE_RE = /\b(FROM|JOIN)\s+'([^'\r\n]+\.(?:json|jsonl|ndjson|csv|tsv))'/gi;

function rewriteAndMountFileLiterals(
  db: DatabaseSync,
  query: string,
  ctx: SqlEngineContext,
  schemas: LoadedTableSchema[],
): string {
  const fileToTable = new Map<string, string>();
  let idx = 0;

  return query.replace(FILE_LITERAL_CLAUSE_RE, (fullMatch, keyword: string, relFile: string) => {
    const cleanFile = relFile.trim();
    if (!cleanFile) return fullMatch;
    const existing = fileToTable.get(cleanFile);
    if (existing) return `${keyword} ${quoteSqlIdent(existing)}`;

    const raw = readSafeFileText(cleanFile, ctx);
    if (raw === undefined) {
      throw new Error(`sql(): referenced file not found: '${cleanFile}'`);
    }
    const rows = parseTextToRows(raw, cleanFile);
    const tableName = `__file_${idx++}`;
    fileToTable.set(cleanFile, tableName);
    schemas.push(loadRowsIntoTable(db, tableName, rows, `'${cleanFile}'`));
    return `${keyword} ${quoteSqlIdent(tableName)}`;
  });
}

function formatSchemaCatalog(schemas: LoadedTableSchema[]): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  for (const s of schemas) {
    seen.add(s.name);
    const label = s.aliasLabel ? `${s.aliasLabel} [as ${s.name}]` : s.name;
    const cols = s.columns.length <= 16
      ? s.columns.join(", ")
      : `${s.columns.slice(0, 15).join(", ")}, ...+${s.columns.length - 15} more`;
    parts.push(`${label}(${cols})`);
  }
  for (const [sysName, sysCols] of Object.entries(SYSTEM_TABLE_SCHEMAS)) {
    if (seen.has(sysName)) continue;
    parts.push(`${sysName}(${sysCols.slice(0, 5).join(", ")}${sysCols.length > 5 ? ", ..." : ""})`);
  }
  return `Available tables & columns: ${parts.join(", ")}`;
}

function wrapSqlResultArray(rows: SqlRow[]): SqlResultRows {
  const columns = rows.length > 0 ? Object.keys(rows[0]!) : [];
  try {
    Object.defineProperty(rows, "rows", { value: rows, enumerable: false, configurable: true });
    Object.defineProperty(rows, "columns", { value: columns, enumerable: false, configurable: true });
    Object.defineProperty(rows, "rowCount", { value: rows.length, enumerable: false, configurable: true });
  } catch {}
  return rows as SqlResultRows;
}

function normalizeSqlBindParams(
  stmtSql: string,
  params: unknown,
): { mode: "none" } | { mode: "positional"; values: Array<string | number | null> } | { mode: "named"; values: Record<string, string | number | null> } {
  if (params === undefined || params === null) return { mode: "none" };
  if (Array.isArray(params)) {
    return { mode: "positional", values: params.map(toSqliteCell) };
  }
  if (typeof params === "object") {
    const out: Record<string, string | number | null> = {};
    for (const [k, v] of Object.entries(params as Record<string, unknown>)) {
      const val = toSqliteCell(v);
      if (/^[:@$]/.test(k)) {
        out[k] = val;
      } else if (stmtSql.includes(`$${k}`)) {
        out[`$${k}`] = val;
      } else if (stmtSql.includes(`@${k}`)) {
        out[`@${k}`] = val;
      } else {
        out[`:${k}`] = val;
      }
    }
    return { mode: "named", values: out };
  }
  return { mode: "positional", values: [toSqliteCell(params)] };
}

function executeSqlCore(
  primaryData: { hasData: boolean; source?: unknown },
  rawQuery: string,
  params: unknown,
  ctx: SqlEngineContext,
): SqlResultRows {
  const queryText = String(rawQuery ?? "").trim();
  if (!queryText) {
    throw new Error("sql() requires a non-empty SQL query string");
  }

  const db = new DatabaseSync(":memory:");
  const schemas: LoadedTableSchema[] = [];

  try {
    if (primaryData.hasData) {
      const rows = extractRowsFromSource(primaryData.source, ctx);
      const schema = loadRowsIntoTable(db, "t", rows);
      schemas.push(schema);
      // Zero-cost alias so both `FROM t` (canonical) and `FROM rows` work seamlessly.
      db.exec(`CREATE VIEW IF NOT EXISTS "rows" AS SELECT * FROM "t"`);
    }

    // Mount single-quoted file literals (`FROM 'path/to/data.json'`)
    const rewrittenQuery = rewriteAndMountFileLiterals(db, queryText, ctx, schemas);

    // Lazy-mount system views only when referenced in query
    const needsGraph = /\b(?:code_symbols|code_edges|code_contracts)\b/i.test(rewrittenQuery);
    const needsFrames = /\bsession_frames\b/i.test(rewrittenQuery);
    const needsTrace = /\btrace_calls\b/i.test(rewrittenQuery);
    if (needsGraph) {
      mountGraphViewsSnapshotSafe(db, ctx, schemas);
    }
    if (needsFrames) {
      mountSessionFramesReadOnly(db, ctx, schemas);
    }
    if (needsTrace) {
      mountTraceCallsView(db, ctx, schemas);
    }

    try {
      const stmt = db.prepare(rewrittenQuery);
      const bound = normalizeSqlBindParams(rewrittenQuery, params);
      let rawOut: unknown[];
      if (bound.mode === "positional") {
        rawOut = stmt.all(...bound.values);
      } else if (bound.mode === "named") {
        rawOut = stmt.all(bound.values);
      } else {
        rawOut = stmt.all();
      }
      const plainRows: SqlRow[] = rawOut.map((r) => ({ ...(r as Record<string, unknown>) }));
      return wrapSqlResultArray(plainRows);
    } catch (sqlErr) {
      const msg = sqlErr instanceof Error ? sqlErr.message : String(sqlErr);
      if (/no such (?:table|column)|ambiguous column/i.test(msg)) {
        throw new Error(`${msg}\n${formatSchemaCatalog(schemas)}`);
      }
      throw sqlErr;
    }
  } finally {
    try { db.close(); } catch {}
  }
}

/**
 * Global `sql(...)` entrypoint for V8 REPL:
 * - `sql("SELECT ... FROM 'data.json' ...")`
 * - `sql("SELECT ... FROM session_frames WHERE tool = ?", ["bash"])`
 * - `sql(myArrayOrObj, "SELECT currency, SUM(amount) FROM t GROUP BY 1", params?)`
 */
export function runGlobalSql(
  queryOrData: unknown,
  maybeQueryOrParams?: unknown,
  maybeParams?: unknown,
  ctx?: SqlEngineContext,
): SqlResultRows {
  const effectiveCtx: SqlEngineContext = ctx ?? { cwd: process.cwd() };
  if (typeof queryOrData === "string") {
    return executeSqlCore({ hasData: false }, queryOrData, maybeQueryOrParams, effectiveCtx);
  }
  if (typeof maybeQueryOrParams !== "string") {
    throw new TypeError("sql(data, query, params?) expects a SQL query string as the second argument");
  }
  return executeSqlCore(
    { hasData: true, source: queryOrData },
    maybeQueryOrParams,
    maybeParams,
    effectiveCtx,
  );
}

/**
 * Method helper for `(await read("...")).sql(query, params?)`, `$frame(id).sql(...)`, `last.*.sql(...)`.
 */
export function runSqlOnResult(
  source: unknown,
  query: string,
  params?: unknown,
  ctx?: SqlEngineContext,
): SqlResultRows {
  const effectiveCtx: SqlEngineContext = ctx ?? { cwd: process.cwd() };
  return executeSqlCore({ hasData: true, source }, query, params, effectiveCtx);
}
