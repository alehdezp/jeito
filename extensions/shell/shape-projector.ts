/**
 * 4-Layer Anti-Blob Smart Projection Engine (V7 Unified Session Substrate).
 *
 * Layer A: Envelope Stripping + Uniform `.rows` Normalization
 * Layer B: <=40-token Structural `ShapeDigest` (<5 ms even on 5 MB payloads)
 * Layer C: GCF Column/Row Slicing & Tabular Return Formatter via `@blackwell-systems/gcf`
 * Layer D: Scalar-First Headered `.tsv` Generator (<=4 MB eager, >4 MB lazy)
 */
import { encodeGeneric } from "@blackwell-systems/gcf";

// ---------------------------------------------------------------------------
// Layer A — Envelope Stripping + Uniform `.rows` Normalization
// ---------------------------------------------------------------------------

export const PROVIDER_ENVELOPE_KEYS = new Set([
  "tinyfishResult",
  "tinyfish",
  "serper",
  "exa",
  "tavily",
]);

export const ENVELOPE_NOISE_KEYS = new Set([
  "ok",
  "status",
  "text",
  "rawText",
  "textFilesComplete",
  "seen",
  "__seen",
  "logPath",
  "recovery",
  "teePath",
  ...PROVIDER_ENVELOPE_KEYS,
]);

export const PRESERVED_META_KEYS = new Set([
  "complete",
  "closureComplete",
  "exhaustiveLiteralZero",
  "error",
  "corpus",
  "total",
  "totalMatches",
  "count",
  "truncated",
  "isError",
  "exitCode",
]);

const KNOWN_COLLECTION_PATHS: ReadonlyArray<{ path: readonly string[]; name: string }> = [
  { path: ["matches"], name: "matches" },
  { path: ["items"], name: "items" },
  { path: ["hits"], name: "hits" },
  { path: ["results"], name: "results" },
  { path: ["targets"], name: "targets" },
  { path: ["callers", "items"], name: "callers" },
  { path: ["imports", "items"], name: "imports" },
  { path: ["docs", "items"], name: "docs" },
  { path: ["coupled", "items"], name: "coupled" },
  { path: ["callees", "items"], name: "callees" },
  { path: ["importers", "items"], name: "importers" },
  { path: ["state", "writers"], name: "writers" },
  { path: ["neighborhood", "callers"], name: "callers" },
  { path: ["commits"], name: "commits" },
  { path: ["elements"], name: "elements" },
  { path: ["entries"], name: "entries" },
  { path: ["records"], name: "records" },
  { path: ["rows"], name: "rows" },
  { path: ["files"], name: "files" },
];

export interface PrimaryCollection {
  tableName: string;
  rows: Record<string, unknown>[];
}

export interface StripEnvelopeResult {
  data: unknown;
  meta: Record<string, unknown>;
  rows: Record<string, unknown>[] | null;
  tableName: string | null;
}

const MAX_SANITIZE_DEPTH = 32;
export const DUAL_ARRAY_TARGET_SYM = Symbol.for("jeito.dualArrayTarget");
export const DUAL_VALUE_TARGET_SYM = Symbol.for("jeito.dualValueTarget");

function unwrapDualProxy(val: unknown): { unwrapped: boolean; value: unknown } {
  if (typeof val !== "function") return { unwrapped: false, value: val };
  const dualArr = (val as any)[DUAL_ARRAY_TARGET_SYM];
  if (Array.isArray(dualArr)) return { unwrapped: true, value: dualArr };
  const dualBox = (val as any)[DUAL_VALUE_TARGET_SYM];
  if (dualBox && typeof dualBox === "object" && "value" in dualBox) {
    return { unwrapped: true, value: (dualBox as { value: unknown }).value };
  }
  return { unwrapped: false, value: val };
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/**
 * Sanitize arbitrary JS values so they can never throw under `JSON.stringify`
 * or `@blackwell-systems/gcf`'s `encodeGeneric`, and never silently collapse
 * `Date`/`Map`/`Set`/`Uint8Array`/`RegExp`/`Error` into `{}`:
 * - Circular references -> `"[Circular]"` (shared non-circular DAG refs preserved)
 * - `BigInt` -> `"<digits>n"`
 * - Deep nesting (>32) -> `"[MaxDepth]"`
 * - `Date` -> ISO string, `Map` -> plain object, `Set` -> array,
 *   `Uint8Array`/`Buffer` -> `"<Uint8Array(N)>"`, `RegExp`/`Error` -> string
 */
export function sanitizeForSerialization(
  val: unknown,
  seen: WeakSet<object> = new WeakSet(),
  depth = 0,
): unknown {
  if (val === null || val === undefined) return val;
  const t = typeof val;
  if (t === "string" || t === "boolean") return val;
  if (t === "number") return Number.isFinite(val as number) ? val : String(val);
  if (t === "bigint") return `${(val as bigint).toString()}n`;
  if (t === "symbol") return String(val);
  if (t === "function") {
    const dual = unwrapDualProxy(val);
    if (dual.unwrapped) {
      return sanitizeForSerialization(dual.value, seen, depth + 1);
    }
    return String(val);
  }

  if (depth >= MAX_SANITIZE_DEPTH) return "[MaxDepth]";

  if (val instanceof Date) {
    return Number.isNaN(val.getTime()) ? "Invalid Date" : val.toISOString();
  }
  if (val instanceof RegExp) return val.toString();
  if (val instanceof Error) {
    return val.message ? `${val.name}: ${val.message}` : val.name;
  }
  if (val instanceof URL) return val.toString();
  if (typeof Buffer !== "undefined" && Buffer.isBuffer(val)) {
    return `<Uint8Array(${val.byteLength})>`;
  }
  if (val instanceof Uint8Array) {
    return `<Uint8Array(${val.byteLength})>`;
  }
  if (ArrayBuffer.isView(val)) {
    const name = val.constructor?.name || "TypedArray";
    return `<${name}(${val.byteLength})>`;
  }
  if (val instanceof ArrayBuffer) {
    return `<ArrayBuffer(${val.byteLength})>`;
  }

  const obj = val as object;
  if (seen.has(obj)) return "[Circular]";
  seen.add(obj);
  try {
    if (val instanceof Map) {
      const out: Record<string, unknown> = {};
      for (const [mk, mv] of val.entries()) {
        const sv = sanitizeForSerialization(mv, seen, depth + 1);
        if (sv !== undefined) out[safePredicateString(mk)] = sv;
      }
      return out;
    }
    if (val instanceof Set) {
      const out: unknown[] = [];
      for (const item of val.values()) {
        out.push(sanitizeForSerialization(item, seen, depth + 1));
      }
      return out;
    }
    if (Array.isArray(val)) {
      const out = new Array<unknown>(val.length);
      for (let i = 0; i < val.length; i++) {
        out[i] = i in val ? sanitizeForSerialization(val[i], seen, depth + 1) : null;
      }
      return out;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v === undefined) continue;
      out[k] = sanitizeForSerialization(v, seen, depth + 1);
    }
    return out;
  } finally {
    seen.delete(obj);
  }
}

function isObjectArray(v: unknown): v is Record<string, unknown>[] {
  if (!Array.isArray(v) || v.length === 0) return false;
  const sampleLimit = Math.min(v.length, 16);
  let objCount = 0;
  for (let i = 0; i < sampleLimit; i++) {
    if (i in v && isPlainObject(v[i])) objCount++;
  }
  return objCount > 0 && objCount * 2 >= sampleLimit;
}

function stripRowProviderNoise(row: unknown): Record<string, unknown> | unknown {
  if (!isPlainObject(row)) return row;
  let hasNoise = false;
  for (const k of PROVIDER_ENVELOPE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(row, k)) {
      hasNoise = true;
      break;
    }
  }
  if (!hasNoise) return row;
  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (!PROVIDER_ENVELOPE_KEYS.has(k)) cleaned[k] = v;
  }
  return cleaned;
}

function mapRowsStripNoise(rows: unknown[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (let i = 0; i < rows.length; i++) {
    if (!(i in rows)) continue;
    const item = rows[i];
    if (!isPlainObject(item)) continue;
    out.push(stripRowProviderNoise(item) as Record<string, unknown>);
  }
  return out;
}

function getNested(obj: Record<string, unknown>, path: readonly string[]): unknown {
  let cur: unknown = obj;
  for (const seg of path) {
    if (!isPlainObject(cur)) return undefined;
    cur = cur[seg];
  }
  return cur;
}

export function detectPrimaryCollection(value: unknown): PrimaryCollection | null {
  if (Array.isArray(value)) {
    if (value.length === 0) return { tableName: "rows", rows: [] };
    if (isObjectArray(value)) return { tableName: "rows", rows: value };
    return null;
  }
  if (!isPlainObject(value)) return null;

  for (const candidate of KNOWN_COLLECTION_PATHS) {
    const val = getNested(value, candidate.path);
    if (isObjectArray(val)) {
      return { tableName: candidate.name, rows: val };
    }
  }

  // Fallback: dominant Object[] anywhere at depth 1 or 2 (e.g. external API JSON `{ meta, boards: [...] }`).
  let best: PrimaryCollection | null = null;
  for (const [k, v] of Object.entries(value)) {
    if (isObjectArray(v)) {
      if (!best || v.length > best.rows.length) {
        best = { tableName: k, rows: v };
      }
    } else if (isPlainObject(v)) {
      for (const [subK, subV] of Object.entries(v)) {
        if (isObjectArray(subV)) {
          if (!best || subV.length > best.rows.length) {
            best = { tableName: `${k}.${subK}`, rows: subV };
          }
        }
      }
    }
  }
  if (best) return best;

  // Empty known collection fallback
  for (const candidate of KNOWN_COLLECTION_PATHS) {
    const val = getNested(value, candidate.path);
    if (Array.isArray(val) && val.length === 0) {
      return { tableName: candidate.name, rows: [] };
    }
  }
  return null;
}

/**
 * Strip wrapper noise into `.meta` (preserving `complete`, `closureComplete`,
 * `exhaustiveLiteralZero`, `error`), detect primary collection, and normalize
 * `.rows` without mutating the input payload.
 */
export function stripEnvelope(payload: unknown): StripEnvelopeResult {
  const meta: Record<string, unknown> = {};
  if (payload === null || payload === undefined || typeof payload !== "object") {
    return { data: payload, meta, rows: null, tableName: null };
  }

  if (Array.isArray(payload)) {
    const cleanedRows = isObjectArray(payload) ? mapRowsStripNoise(payload) : null;
    return {
      data: cleanedRows ?? payload,
      meta,
      rows: cleanedRows ?? (payload.length === 0 ? [] : null),
      tableName: cleanedRows || payload.length === 0 ? "rows" : null,
    };
  }

  if (!isPlainObject(payload)) {
    return { data: sanitizeForSerialization(payload), meta, rows: null, tableName: null };
  }

  const obj = payload;
  const stripped: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(obj)) {
    if (ENVELOPE_NOISE_KEYS.has(key)) {
      meta[key] = val;
      continue;
    }
    if (PRESERVED_META_KEYS.has(key)) {
      meta[key] = val;
      stripped[key] = val;
      continue;
    }
    stripped[key] = val;
  }

  // Hoist nested corpus.exhaustiveLiteralZero / closureComplete if present.
  if (isPlainObject(obj.corpus)) {
    if ("exhaustiveLiteralZero" in obj.corpus && meta.exhaustiveLiteralZero === undefined) {
      meta.exhaustiveLiteralZero = obj.corpus.exhaustiveLiteralZero;
    }
    if ("closureComplete" in obj.corpus && meta.closureComplete === undefined) {
      meta.closureComplete = obj.corpus.closureComplete;
    }
  }

  const primary = detectPrimaryCollection(stripped);
  let rows: Record<string, unknown>[] | null = null;
  let tableName: string | null = null;
  if (primary) {
    tableName = primary.tableName;
    rows = mapRowsStripNoise(primary.rows);
    if (tableName in stripped && Array.isArray(stripped[tableName])) {
      stripped[tableName] = rows;
    }
  }

  const normalizedData = attachRowsView(stripped, rows);
  return { data: normalizedData, meta, rows, tableName };
}

/**
 * Expose a non-mutating `.rows` getter alongside original keys on an object.
 */
export function attachRowsView<T>(value: T, rows?: Record<string, unknown>[] | null): T & { readonly rows: Record<string, unknown>[] } {
  if (!isPlainObject(value)) {
    return value as T & { readonly rows: Record<string, unknown>[] };
  }
  const resolvedRows = rows ?? detectPrimaryCollection(value)?.rows ?? [];
  if (Object.prototype.hasOwnProperty.call(value, "rows") && Array.isArray(value.rows)) {
    return value as T & { readonly rows: Record<string, unknown>[] };
  }
  const copy = { ...value };
  Object.defineProperty(copy, "rows", {
    get() {
      return resolvedRows;
    },
    enumerable: false,
    configurable: true,
  });
  return copy as T & { readonly rows: Record<string, unknown>[] };
}

// ---------------------------------------------------------------------------
// Layer B — <=40-Token Structural `ShapeDigest` (<5 ms even on 5 MB payloads)
// ---------------------------------------------------------------------------

export interface ColumnShape {
  name: string;
  type: "str" | "num" | "bool" | "obj" | "arr" | "null" | "mixed";
  uniqueCount?: number;
  samples?: string[];
  topValues?: Array<{ value: string; count: number; firstRow: number }>;
  rareValues?: Array<{ value: string; count: number; firstRow: number }>;
  min?: number;
  max?: number;
  avgBytes?: number;
  medBytes?: number;
  maxBytes?: number;
  maxBytesRow?: number;
  isBlob?: boolean;
  isSizeOutlier?: boolean;
  isSparse?: boolean;
  presentCount?: number;
  firstPresentRow?: number;
  nullCount?: number;
  firstNullRow?: number;
  missingCount?: number;
  firstMissingRow?: number;
  nanCount?: number;
  firstNanRow?: number;
  infCount?: number;
  firstInfRow?: number;
}

export interface SparseColumnInfo {
  name: string;
  count: number;
  firstRow: number;
}

export interface AnomalyRowInfo {
  rowIndex: number;
  score: number;
  reasons: string[];
}

export interface ShapeDigestResult {
  tableName: string;
  rowCount: number;
  scannedRows?: number;
  sampled?: boolean;
  columns: ColumnShape[];
  blobColumns: string[];
  sparseColumns?: SparseColumnInfo[];
  anomalyRows?: AnomalyRowInfo[];
  partialSignals?: string[];
  partialBanner?: string;
  compact: string;
  topLevelKeys?: string[];
  totalBytes?: number;
}

/**
 * Recursively hoist completeness/pagination signals at depth <= 3 onto a
 * mandatory `⚠ PARTIAL:` banner so nested `meta.complete: false`, `nextCursor`,
 * `hasMore`, `truncated`, or `closureComplete: false` never vanish silently.
 */
export function extractPartialSignals(payload: unknown, maxDepth = 3): { signals: string[]; banner?: string } {
  const signals: string[] = [];
  const seen = new WeakSet<object>();
  const visit = (node: unknown, prefix: string, depth: number) => {
    if (depth > maxDepth || !isPlainObject(node)) return;
    if (seen.has(node)) return;
    seen.add(node);
    for (const [k, v] of Object.entries(node)) {
      const keyPath = prefix ? `${prefix}.${k}` : k;
      if ((k === "complete" || k === "closureComplete") && v === false) {
        signals.push(`${keyPath}=false`);
      } else if ((k === "truncated" || k === "hasMore" || k === "has_more") && v === true) {
        signals.push(`${keyPath}=true`);
      } else if (
        (k === "nextCursor" || k === "next_cursor" || k === "cursor" || k === "nextPage" || k === "nextPageToken" || k === "truncatedAt")
        && ((typeof v === "string" && v.trim().length > 0) || (typeof v === "number" && Number.isFinite(v)))
      ) {
        const disp = typeof v === "string" ? JSON.stringify(v.length > 40 ? `${v.slice(0, 37)}...` : v) : String(v);
        signals.push(`${keyPath}=${disp}`);
      } else if (isPlainObject(v) && depth < maxDepth) {
        visit(v, keyPath, depth + 1);
      }
    }
  };
  visit(payload, "", 0);
  if (signals.length === 0) return { signals };
  return { signals, banner: `⚠ PARTIAL: ${signals.join(" · ")}` };
}

export interface ShapeDigestOptions {
  label?: string;
  maxSampleRows?: number;
  blobThresholdBytes?: number;
  totalBytes?: number;
  maxColumnsInDigest?: number;
}

function classifyValueType(v: unknown): ColumnShape["type"] {
  if (v === null || v === undefined) return "null";
  if (typeof v === "string" || typeof v === "bigint") return "str";
  if (typeof v === "number") return "num";
  if (typeof v === "boolean") return "bool";
  if (Array.isArray(v) || v instanceof Set) return "arr";
  if (v instanceof Date || v instanceof RegExp || v instanceof Error || v instanceof Uint8Array || ArrayBuffer.isView(v)) {
    return "str";
  }
  if (typeof v === "object") return "obj";
  return "str";
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${Math.round(bytes)}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)}MB`;
}

function estimateValueBytes(v: unknown, depth = 0): number {
  if (v === null || v === undefined) return 4;
  const t = typeof v;
  if (t === "string") return (v as string).length + 2;
  if (t === "number") return 8;
  if (t === "boolean") return v ? 4 : 5;
  if (t === "bigint") return (v as bigint).toString().length;
  if (t !== "object" || depth > 8) return 16;
  if (v instanceof Date) return 26;
  if (v instanceof Uint8Array || ArrayBuffer.isView(v)) return (v as ArrayBufferView).byteLength;
  if (Array.isArray(v)) {
    let sum = 2;
    const len = v.length;
    for (let i = 0; i < len; i++) {
      sum += estimateValueBytes(v[i], depth + 1) + 1;
      if (sum > 65_536) return sum + (len - i - 1) * 4;
    }
    return sum;
  }
  let sum = 2;
  const obj = v as Record<string, unknown>;
  for (const k in obj) {
    if (Object.prototype.hasOwnProperty.call(obj, k)) {
      sum += k.length + 4 + estimateValueBytes(obj[k], depth + 1);
      if (sum > 65_536) return sum;
    }
  }
  return sum;
}

function computeMedian(samples: number[]): number {
  if (samples.length === 0) return 0;
  const sorted = samples.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

function buildSampleIndices(rowCount: number, maxSampleRows: number): number[] {
  if (rowCount <= maxSampleRows) {
    const indices = new Array<number>(rowCount);
    for (let i = 0; i < rowCount; i++) indices[i] = i;
    return indices;
  }
  const cap = Math.max(2, maxSampleRows);
  const headEnd = Math.min(32, cap - 1);
  const indices: number[] = [];
  for (let i = 0; i < headEnd; i++) indices.push(i);
  const tailSlots = cap - headEnd - 1;
  const span = (rowCount - 1) - headEnd;
  let last = headEnd - 1;
  for (let k = 0; k < tailSlots; k++) {
    let idx = headEnd + Math.floor((k * span) / Math.max(1, tailSlots));
    if (idx <= last) idx = last + 1;
    if (idx >= rowCount - 1) break;
    indices.push(idx);
    last = idx;
  }
  if (indices[indices.length - 1] !== rowCount - 1) indices.push(rowCount - 1);
  return indices;
}

export function computeShapeDigest(value: unknown, options: ShapeDigestOptions = {}): ShapeDigestResult {
  const blobThreshold = options.blobThresholdBytes ?? 200;
  const maxSampleRows = options.maxSampleRows ?? 10_000;
  const maxColsInDigest = options.maxColumnsInDigest ?? 8;
  const partial = extractPartialSignals(value, 3);

  const primary = detectPrimaryCollection(value);
  const topLevelKeys = isPlainObject(value) ? Object.keys(value) : undefined;

  if (!primary) {
    if (isPlainObject(value)) {
      const keys = Object.keys(value);
      const cols: ColumnShape[] = [];
      const blobColumns: string[] = [];
      for (const k of keys.slice(0, 16)) {
        const v = value[k];
        const t = classifyValueType(v);
        const avgBytes = typeof v === "string" ? v.length : undefined;
        const isBlob = avgBytes !== undefined && avgBytes > blobThreshold;
        if (isBlob) blobColumns.push(k);
        cols.push({ name: k, type: t, ...(avgBytes !== undefined ? { avgBytes } : {}), ...(isBlob ? { isBlob: true } : {}) });
      }
      const parts = cols.slice(0, maxColsInDigest).map((c) => {
        if (c.isBlob && c.avgBytes !== undefined) return `${c.name}:str(~${formatByteSize(c.avgBytes)})`;
        const v = value[c.name];
        if (Array.isArray(v)) return `${c.name}:arr[${v.length}]`;
        return `${c.name}:${c.type}`;
      });
      const hiddenKeys = keys.slice(maxColsInDigest);
      const overflow = hiddenKeys.length > 0 ? `, +${hiddenKeys.length} cols: ${hiddenKeys.join(", ")}` : "";
      const compact = `{${parts.join(", ")}${overflow}}`;
      return {
        tableName: options.label ?? "object",
        rowCount: 1,
        scannedRows: 1,
        sampled: false,
        columns: cols,
        blobColumns,
        ...(partial.banner ? { partialSignals: partial.signals, partialBanner: partial.banner } : {}),
        compact,
        topLevelKeys,
        totalBytes: options.totalBytes,
      };
    }

    if (Array.isArray(value)) {
      const elemType = value.length > 0 ? classifyValueType(value[0]) : "null";
      return {
        tableName: options.label ?? "items",
        rowCount: value.length,
        scannedRows: value.length,
        sampled: false,
        columns: [],
        blobColumns: [],
        compact: `${options.label ?? "items"}[${value.length}]:${elemType}`,
        totalBytes: options.totalBytes,
      };
    }

    const t = classifyValueType(value);
    const bytes = typeof value === "string" ? value.length : undefined;
    return {
      tableName: options.label ?? "value",
      rowCount: 1,
      scannedRows: 1,
      sampled: false,
      columns: [],
      blobColumns: [],
      compact: bytes !== undefined && bytes > blobThreshold ? `str(~${formatByteSize(bytes)})` : `${t}`,
      totalBytes: options.totalBytes,
    };
  }

  const { tableName, rows } = primary;
  const rowCount = rows.length;
  if (rowCount === 0) {
    return {
      tableName,
      rowCount: 0,
      scannedRows: 0,
      sampled: false,
      columns: [],
      blobColumns: [],
      compact: `${tableName}[0]{}`,
      topLevelKeys,
      totalBytes: options.totalBytes,
    };
  }

  const sampleIndices = buildSampleIndices(rowCount, maxSampleRows);
  const isSampled = sampleIndices.length < rowCount;
  const sizeSampleStep = Math.max(1, Math.floor(sampleIndices.length / 256));

  interface ColAcc {
    name: string;
    types: Set<ColumnShape["type"]>;
    typeCounts: Map<ColumnShape["type"], number>;
    valueCounts: Map<string, { count: number; firstRow: number }>;
    uniqueCapped: boolean;
    min: number;
    max: number;
    finiteNumCount: number;
    nanCount: number;
    firstNanRow: number;
    infCount: number;
    firstInfRow: number;
    nanStrCount: number;
    firstNanStrRow: number;
    infStrCount: number;
    firstInfStrRow: number;
    regularStrCount: number;
    strBytesSum: number;
    strCount: number;
    objBytesSum: number;
    objCount: number;
    sizeSamples: number[];
    maxBytes: number;
    maxBytesRow: number;
    presentCount: number;
    firstPresentRow: number;
    nullCount: number;
    firstNullRow: number;
    firstMissingRow: number;
    lastSeenSamplePos: number;
  }

  const colOrder: string[] = [];
  const accs = new Map<string, ColAcc>();
  const presentInAllSoFar: ColAcc[] = [];
  const rowByteSamples: number[] = [];
  let sampledCount = 0;
  let firstValidRowIdx = -1;

  for (let samplePos = 0; samplePos < sampleIndices.length; samplePos++) {
    const rowIdx = sampleIndices[samplePos]!;
    const row = rows[rowIdx];
    if (!isPlainObject(row)) continue;
    if (firstValidRowIdx === -1) firstValidRowIdx = rowIdx;
    sampledCount++;
    const takeSizeSample = samplePos % sizeSampleStep === 0;
    let rowBytes = 2;
    let seenInAllCount = 0;

    for (const k of Object.keys(row)) {
      if (PROVIDER_ENVELOPE_KEYS.has(k)) continue;
      const v = row[k];
      if (v === undefined) continue;

      let acc = accs.get(k);
      if (!acc) {
        acc = {
          name: k,
          types: new Set(),
          typeCounts: new Map(),
          valueCounts: new Map(),
          uniqueCapped: false,
          min: Infinity,
          max: -Infinity,
          finiteNumCount: 0,
          nanCount: 0,
          firstNanRow: -1,
          infCount: 0,
          firstInfRow: -1,
          nanStrCount: 0,
          firstNanStrRow: -1,
          infStrCount: 0,
          firstInfStrRow: -1,
          regularStrCount: 0,
          strBytesSum: 0,
          strCount: 0,
          objBytesSum: 0,
          objCount: 0,
          sizeSamples: [],
          maxBytes: 0,
          maxBytesRow: -1,
          presentCount: 0,
          firstPresentRow: rowIdx,
          nullCount: 0,
          firstNullRow: -1,
          firstMissingRow: sampledCount > 1 ? firstValidRowIdx : -1,
          lastSeenSamplePos: -1,
        };
        accs.set(k, acc);
        colOrder.push(k);
        if (acc.firstMissingRow === -1) presentInAllSoFar.push(acc);
      }

      acc.presentCount++;
      acc.lastSeenSamplePos = samplePos;
      if (acc.firstMissingRow === -1) seenInAllCount++;

      if (v === null) {
        acc.nullCount++;
        if (acc.firstNullRow === -1) acc.firstNullRow = rowIdx;
        rowBytes += k.length + 8;
        continue;
      }

      const t = classifyValueType(v);
      if (t === "num") {
        const n = v as number;
        rowBytes += k.length + 12;
        if (Number.isNaN(n)) {
          acc.nanCount++;
          if (acc.firstNanRow === -1) acc.firstNanRow = rowIdx;
        } else if (!Number.isFinite(n)) {
          acc.infCount++;
          if (acc.firstInfRow === -1) acc.firstInfRow = rowIdx;
        } else {
          acc.types.add("num");
          acc.typeCounts.set("num", (acc.typeCounts.get("num") ?? 0) + 1);
          if (n < acc.min) acc.min = n;
          if (n > acc.max) acc.max = n;
          acc.finiteNumCount++;
        }
      } else if (t === "str") {
        const s = typeof v === "string" ? v : String(sanitizeForSerialization(v));
        const len = s.length;
        rowBytes += k.length + len + 6;
        if (typeof v === "string" && s === "NaN") {
          acc.nanStrCount++;
          if (acc.firstNanStrRow === -1) acc.firstNanStrRow = rowIdx;
        } else if (typeof v === "string" && (s === "Infinity" || s === "-Infinity")) {
          acc.infStrCount++;
          if (acc.firstInfStrRow === -1) acc.firstInfStrRow = rowIdx;
        } else {
          acc.regularStrCount++;
          acc.types.add("str");
          acc.typeCounts.set("str", (acc.typeCounts.get("str") ?? 0) + 1);
        }
        acc.strBytesSum += len;
        acc.strCount++;
        if (takeSizeSample) acc.sizeSamples.push(len);
        if (len > acc.maxBytes) {
          acc.maxBytes = len;
          acc.maxBytesRow = rowIdx;
        }
        if (!acc.uniqueCapped) {
          if (len <= 80) {
            const prev = acc.valueCounts.get(s);
            if (prev) prev.count++;
            else {
              acc.valueCounts.set(s, { count: 1, firstRow: rowIdx });
              if (acc.valueCounts.size > 32) {
                acc.uniqueCapped = true;
                acc.valueCounts.clear();
              }
            }
          } else {
            acc.uniqueCapped = true;
            acc.valueCounts.clear();
          }
        }
      } else if (t === "obj" || t === "arr") {
        acc.types.add(t);
        acc.typeCounts.set(t, (acc.typeCounts.get(t) ?? 0) + 1);
        const b = estimateValueBytes(v);
        rowBytes += k.length + b + 4;
        acc.objBytesSum += b;
        acc.objCount++;
        if (takeSizeSample) acc.sizeSamples.push(b);
        if (b > acc.maxBytes) {
          acc.maxBytes = b;
          acc.maxBytesRow = rowIdx;
        }
      } else {
        acc.types.add(t);
        acc.typeCounts.set(t, (acc.typeCounts.get(t) ?? 0) + 1);
        rowBytes += k.length + 9;
      }
    }

    if (seenInAllCount < presentInAllSoFar.length) {
      for (let p = presentInAllSoFar.length - 1; p >= 0; p--) {
        const candidate = presentInAllSoFar[p]!;
        if (candidate.lastSeenSamplePos !== samplePos) {
          candidate.firstMissingRow = rowIdx;
          presentInAllSoFar.splice(p, 1);
        }
      }
    }
    if (takeSizeSample) rowByteSamples.push(rowBytes);
  }

  const medianRowBytes = computeMedian(rowByteSamples);
  const columns: ColumnShape[] = [];
  const blobColumns: string[] = [];
  const sparseColumns: SparseColumnInfo[] = [];
  const rareValueLookup = new Map<string, Set<string>>();
  let hasAnyAnomalySignal = false;

  for (const c of colOrder) {
    const acc = accs.get(c)!;
    const missingCount = Math.max(0, sampledCount - acc.presentCount);
    const isSparse = sampledCount >= 20 && acc.presentCount > 0 && (acc.presentCount / sampledCount) < 0.05;

    const hasNumeric = acc.finiteNumCount > 0 || acc.nanCount > 0 || acc.infCount > 0;
    const nonFiniteStrAsNum = hasNumeric && acc.regularStrCount === 0 && (acc.types.size === 0 || (acc.types.size === 1 && acc.types.has("num")));
    if (nonFiniteStrAsNum) {
      acc.types.add("num");
    } else {
      if (acc.nanCount > 0 || acc.infCount > 0) acc.types.add("num");
      if (acc.nanStrCount > 0 || acc.infStrCount > 0) acc.types.add("str");
    }

    const type: ColumnShape["type"] =
      acc.types.size === 0 ? "null" : acc.types.size === 1 ? [...acc.types][0]! : "mixed";

    const totalNanCount = nonFiniteStrAsNum ? acc.nanCount + acc.nanStrCount : acc.nanCount;
    const firstNanRow = nonFiniteStrAsNum
      ? (acc.firstNanRow >= 0 && acc.firstNanStrRow >= 0 ? Math.min(acc.firstNanRow, acc.firstNanStrRow) : Math.max(acc.firstNanRow, acc.firstNanStrRow))
      : acc.firstNanRow;
    const totalInfCount = nonFiniteStrAsNum ? acc.infCount + acc.infStrCount : acc.infCount;
    const firstInfRow = nonFiniteStrAsNum
      ? (acc.firstInfRow >= 0 && acc.firstInfStrRow >= 0 ? Math.min(acc.firstInfRow, acc.firstInfStrRow) : Math.max(acc.firstInfRow, acc.firstInfStrRow))
      : acc.firstInfRow;

    const shape: ColumnShape = {
      name: c,
      type,
      presentCount: acc.presentCount,
      firstPresentRow: acc.firstPresentRow,
      ...(isSparse ? { isSparse: true } : {}),
      ...(acc.nullCount > 0 ? { nullCount: acc.nullCount, firstNullRow: acc.firstNullRow } : {}),
      ...(!isSparse && missingCount > 0 && acc.firstMissingRow >= 0 ? { missingCount, firstMissingRow: acc.firstMissingRow } : {}),
      ...(totalNanCount > 0 ? { nanCount: totalNanCount, firstNanRow } : {}),
      ...(totalInfCount > 0 ? { infCount: totalInfCount, firstInfRow } : {}),
    };

    if (isSparse) {
      sparseColumns.push({ name: c, count: acc.presentCount, firstRow: acc.firstPresentRow });
      hasAnyAnomalySignal = true;
    }
    if (acc.nullCount > 0 && type !== "null") hasAnyAnomalySignal = true;
    if (!isSparse && missingCount > 0) hasAnyAnomalySignal = true;
    if (totalNanCount > 0 || totalInfCount > 0 || type === "mixed") hasAnyAnomalySignal = true;

    if (type === "str" && acc.strCount > 0) {
      const avg = Math.round(acc.strBytesSum / acc.strCount);
      const med = computeMedian(acc.sizeSamples);
      shape.avgBytes = avg;
      shape.medBytes = med;
      shape.maxBytes = acc.maxBytes;
      shape.maxBytesRow = acc.maxBytesRow;
      if (acc.maxBytes > blobThreshold && med > 0 && acc.maxBytes >= med * 4) {
        shape.isSizeOutlier = true;
        hasAnyAnomalySignal = true;
      }
      if (avg > blobThreshold) {
        shape.isBlob = true;
        blobColumns.push(c);
      } else if (!acc.uniqueCapped && acc.valueCounts.size > 0) {
        shape.uniqueCount = acc.valueCounts.size;
        const sortedDesc = [...acc.valueCounts.entries()]
          .map(([val, info]) => ({ value: val, count: info.count, firstRow: info.firstRow }))
          .sort((a, b) => b.count - a.count || a.firstRow - b.firstRow);
        shape.samples = sortedDesc.slice(0, 4).map((e) => e.value);
        shape.topValues = sortedDesc.slice(0, 2);
        const rareThreshold = acc.strCount * 0.05;
        const rareCandidates = sortedDesc.filter((e, idx) => idx > 0 && (e.count < rareThreshold || (sortedDesc.length >= 5 && idx >= sortedDesc.length - 2)));
        const sortedRare = rareCandidates
          .slice()
          .sort((a, b) => a.count - b.count || a.firstRow - b.firstRow);
        if (sortedRare.length > 0 && (sortedRare[0]!.count < rareThreshold || sortedDesc.length >= 5)) {
          shape.rareValues = sortedRare.slice(0, 2);
          const rareSet = new Set(sortedDesc.filter((e, idx) => idx > 0 && e.count < rareThreshold).map((e) => e.value));
          if (rareSet.size > 0) {
            rareValueLookup.set(c, rareSet);
            hasAnyAnomalySignal = true;
          }
        }
      }
    } else if (type === "num" && acc.finiteNumCount > 0) {
      shape.min = acc.min;
      shape.max = acc.max;
    } else if ((type === "obj" || type === "arr") && acc.objCount > 0) {
      const avg = Math.round(acc.objBytesSum / acc.objCount);
      const med = computeMedian(acc.sizeSamples);
      let exactMax = acc.maxBytes;
      if (acc.maxBytesRow >= 0 && acc.maxBytes > blobThreshold) {
        try {
          const maxVal = rows[acc.maxBytesRow]?.[c];
          if (maxVal !== undefined) {
            exactMax = JSON.stringify(sanitizeForSerialization(maxVal)).length;
          }
        } catch {
          // keep estimate
        }
      }
      shape.avgBytes = avg;
      shape.medBytes = med;
      shape.maxBytes = exactMax;
      shape.maxBytesRow = acc.maxBytesRow;
      if (exactMax > blobThreshold && med > 0 && exactMax >= med * 4) {
        shape.isSizeOutlier = true;
        hasAnyAnomalySignal = true;
      }
      if (avg > blobThreshold) {
        shape.isBlob = true;
        blobColumns.push(c);
      }
    }
    columns.push(shape);
  }

  // Score anomalous rows (only when anomaly signals exist -> 0 ms overhead on clean datasets!)
  let anomalyRows: AnomalyRowInfo[] | undefined;
  if (hasAnyAnomalySignal && sampledCount >= 4) {
    const sparseNames = sparseColumns.map((s) => s.name);
    const checkCols = columns.filter((c) =>
      !c.isSparse && (
        (c.nullCount && c.nullCount > 0 && c.type !== "null" && (c.presentCount ?? 0) >= sampledCount * 0.5 && c.nullCount < sampledCount * 0.2)
        || (c.missingCount && c.missingCount > 0 && c.missingCount < sampledCount * 0.2)
        || (c.nanCount && c.nanCount > 0)
        || (c.infCount && c.infCount > 0)
        || c.isSizeOutlier
        || rareValueLookup.has(c.name)
        || c.type === "mixed"
      ),
    );
    const scored: AnomalyRowInfo[] = [];
    for (const rowIdx of sampleIndices) {
      const row = rows[rowIdx];
      if (!isPlainObject(row)) continue;
      let score = 0;
      const reasons: string[] = [];

      for (const sk of sparseNames) {
        if (row[sk] !== undefined) {
          score += 50;
          reasons.push(`sparse:${sk}`);
        }
      }
      for (const col of checkCols) {
        const v = row[col.name];
        if (v === undefined) {
          if (col.missingCount && col.missingCount > 0 && col.missingCount < sampledCount * 0.2) {
            score += 35;
            reasons.push(`missing:${col.name}`);
          }
          continue;
        }
        if (v === null) {
          if (col.nullCount && col.nullCount > 0 && col.type !== "null" && col.nullCount < sampledCount * 0.2) {
            score += 35;
            reasons.push(`null:${col.name}`);
          }
          continue;
        }
        if (col.nanCount && col.nanCount > 0 && ((typeof v === "number" && Number.isNaN(v)) || (col.type === "num" && v === "NaN"))) {
          score += 45;
          reasons.push(`NaN:${col.name}`);
        } else if (col.infCount && col.infCount > 0 && ((typeof v === "number" && !Number.isFinite(v) && !Number.isNaN(v)) || (col.type === "num" && (v === "Infinity" || v === "-Infinity")))) {
          score += 45;
          reasons.push(`±Inf:${col.name}`);
        }
        const rareSet = rareValueLookup.get(col.name);
        if (rareSet && typeof v === "string" && rareSet.has(v)) {
          score += 30;
          reasons.push(`rare:${col.name}=${JSON.stringify(v)}`);
        }
        if (col.isSizeOutlier && col.medBytes !== undefined && col.medBytes > 0) {
          const b = typeof v === "string" ? v.length : estimateValueBytes(v);
          if (b > blobThreshold && b >= col.medBytes * 4) {
            score += 40;
            const dispBytes = rowIdx === col.maxBytesRow && col.maxBytes ? col.maxBytes : b;
            reasons.push(`size:${col.name} ${formatByteSize(dispBytes)}`);
          }
        }
        if (col.type === "mixed") {
          const acc = accs.get(col.name);
          const t = classifyValueType(v);
          const tCount = acc?.typeCounts.get(t) ?? 0;
          if (acc && tCount > 0 && tCount < sampledCount * 0.1) {
            score += 25;
            reasons.push(`type:${col.name}=${t}`);
          }
        }
      }
      if (score > 0 && medianRowBytes > 0) {
        const rb = estimateValueBytes(row);
        if (rb > 512 && rb >= medianRowBytes * 4) {
          score += 20;
        }
      }
      if (score > 0) {
        scored.push({ rowIndex: rowIdx, score, reasons });
      }
    }
    if (scored.length > 0) {
      scored.sort((a, b) => b.score - a.score || a.rowIndex - b.rowIndex);
      anomalyRows = scored.slice(0, 8);
    }
  }

  // Build compact Anomaly-First digest string. Prioritize anomalous cols + scalar cols + blob cols.
  const populatedCols = columns.filter((c) => !c.isSparse);
  const isAnomalousCol = (c: ColumnShape): boolean => Boolean(
    (c.nullCount && c.nullCount > 0 && c.type !== "null")
    || (c.missingCount && c.missingCount > 0)
    || (c.nanCount && c.nanCount > 0)
    || (c.infCount && c.infCount > 0)
    || c.isSizeOutlier
    || (c.rareValues && c.rareValues.length > 0)
    || c.type === "mixed",
  );
  const anomalousCols = populatedCols.filter(isAnomalousCol);
  const effectiveMaxCols = Math.min(12, Math.max(maxColsInDigest, anomalousCols.length + 2));
  const shownSet = new Set<string>();
  const shownCols: ColumnShape[] = [];
  const addCol = (c: ColumnShape) => {
    if (shownSet.has(c.name) || shownCols.length >= effectiveMaxCols) return;
    shownSet.add(c.name);
    shownCols.push(c);
  };
  for (const c of anomalousCols) addCol(c);
  const nonBlobNormal = populatedCols.filter((c) => !c.isBlob && !shownSet.has(c.name));
  const blobNormal = populatedCols.filter((c) => c.isBlob && !shownSet.has(c.name));
  const blobSlots = Math.min(blobNormal.length, 2);
  const scalarSlots = Math.max(0, effectiveMaxCols - shownCols.length - blobSlots);
  for (const c of nonBlobNormal.slice(0, scalarSlots)) addCol(c);
  for (const c of blobNormal.slice(0, blobSlots)) addCol(c);
  for (const c of populatedCols) addCol(c);
  const orderMap = new Map(colOrder.map((name, idx) => [name, idx]));
  shownCols.sort((a, b) => (orderMap.get(a.name) ?? 0) - (orderMap.get(b.name) ?? 0));

  let enumBudget = 2;
  const colStrings = shownCols.map((c) => {
    const notes: string[] = [];
    if (c.nullCount && c.nullCount > 0 && c.type !== "null") notes.push(`${c.nullCount} null @r${c.firstNullRow}`);
    if (c.missingCount && c.missingCount > 0) notes.push(`${c.missingCount} missing @r${c.firstMissingRow}`);
    if (c.nanCount && c.nanCount > 0) notes.push(`${c.nanCount} NaN @r${c.firstNanRow}`);
    if (c.infCount && c.infCount > 0) notes.push(`${c.infCount} ±Inf @r${c.firstInfRow}`);
    const noteSuffix = notes.length > 0 ? `, ${notes.join(", ")}` : "";

    if (c.isSizeOutlier && c.medBytes !== undefined && c.maxBytes !== undefined) {
      return `${c.name}:${c.type}(med ${formatByteSize(c.medBytes)}, max ${formatByteSize(c.maxBytes)} @r${c.maxBytesRow}${noteSuffix})`;
    }
    if (c.isBlob && c.avgBytes !== undefined) {
      return `${c.name}:${c.type}(~${formatByteSize(c.avgBytes)}${noteSuffix})`;
    }
    if (c.type === "num") {
      const rangePart = c.min !== undefined && c.max !== undefined
        ? (c.min === c.max ? `${c.min}` : `${c.min}..${c.max}`)
        : "";
      const inner = [rangePart, ...notes].filter(Boolean).join(", ");
      return inner ? `${c.name}:num(${inner})` : `${c.name}:num`;
    }
    if (c.type === "str" && c.uniqueCount !== undefined && c.uniqueCount <= 20 && rowCount >= 3) {
      if (c.rareValues && c.rareValues.length > 0 && c.topValues && c.topValues.length > 0) {
        const rareSet = new Set(c.rareValues.map((r) => r.value));
        const heads = c.topValues.filter((t) => !rareSet.has(t.value));
        const headList = heads.length > 0 ? heads : c.topValues.slice(0, 1);
        const headStr = headList.map((e) => `${JSON.stringify(e.value)}:${e.count}`).join(", ");
        const rareStr = c.rareValues.map((e) => `${JSON.stringify(e.value)}:${e.count} @r${e.firstRow}`).join(", ");
        const middle = c.uniqueCount > headList.length + c.rareValues.length ? ", ..., " : ", ";
        return `${c.name}:str(${c.uniqueCount}u: ${headStr}${middle}rare:${rareStr}${noteSuffix})`;
      }
      if (c.uniqueCount <= 6 && enumBudget > 0 && c.samples) {
        const sampleText = c.samples.slice(0, 4).map((s) => JSON.stringify(s)).join(",");
        if (sampleText.length <= 32) {
          enumBudget--;
          return `${c.name}:str(${c.uniqueCount}u: ${sampleText}${noteSuffix})`;
        }
        return `${c.name}:str(${c.uniqueCount}u${noteSuffix})`;
      }
    }
    return notes.length > 0 ? `${c.name}:${c.type}(${notes.join(", ")})` : `${c.name}:${c.type}`;
  });

  const hiddenCols = populatedCols.filter((c) => !shownSet.has(c.name)).map((c) => c.name);
  const omitted = hiddenCols.length;
  const suffix = omitted > 0 ? `, +${omitted} cols: ${hiddenCols.join(", ")}` : "";
  const sampledBadge = isSampled ? ` [sampled ${sampledCount}/${rowCount}]` : "";
  const sparseSorted = sparseColumns.slice().sort((a, b) => a.count - b.count || a.firstRow - b.firstRow);
  const sparseAlert = sparseSorted.length > 0
    ? ` | sparse: ${sparseSorted.slice(0, 5).map((s) => `${s.name}(${s.count} @r${s.firstRow})`).join(", ")}${sparseSorted.length > 5 ? `, +${sparseSorted.length - 5} more` : ""}`
    : "";
  const compact = `${tableName}[${rowCount}]${sampledBadge}{${colStrings.join(", ")}${suffix}}${sparseAlert}`;

  return {
    tableName,
    rowCount,
    scannedRows: sampledCount,
    sampled: isSampled,
    columns,
    blobColumns,
    ...(sparseSorted.length > 0 ? { sparseColumns: sparseSorted } : {}),
    ...(anomalyRows ? { anomalyRows } : {}),
    ...(partial.banner ? { partialSignals: partial.signals, partialBanner: partial.banner } : {}),
    compact,
    topLevelKeys,
    totalBytes: options.totalBytes,
  };
}

// ---------------------------------------------------------------------------
// Layer C — GCF Column/Row Slicing & Tabular Return Formatter
// ---------------------------------------------------------------------------

export interface DataPredicate {
  key: string;
  op: "=" | "!=" | ">" | ">=" | "<" | "<=" | "~=";
  rawValue: string;
}

export interface DataSelector {
  table?: string;
  columns?: string[];
  predicates: DataPredicate[];
  range?: { start: number; end: number; oneBased: boolean };
}

export interface ProjectedSliceResult {
  tableName: string;
  totalRows: number;
  matchedRows: number;
  shownRows: number;
  columns: string[];
  rows: Record<string, unknown>[];
  gcf: string;
  digest: ShapeDigestResult;
  elidedColumns: string[];
  previewRowIndices?: number[];
  anomalyPreview?: AnomalyRowInfo[];
  partialSignals?: string[];
  partialBanner?: string;
}

const PREDICATE_RE = /^([A-Za-z0-9_.-]+)\s*(!=|>=|<=|~=|~|==|=|>|<)\s*(.+)$/;
const RANGE_RE = /^(\d+)\s*(?:\.\.|-)\s*(\d+)$/;
const ZERO_BASED_ROW_RANGE_RE = /^@?r(\d+)(?:\s*(?:\.\.|-)\s*(?:@?r)?(\d+))?$/i;

/**
 * Parse Layer C data selectors:
 * - `::table{col1,col2}[key=val][start..end]`
 * - `::{col1,col2}[start..end]`
 * - `::table:1..20`
 * - `::table:@r712..713` / `::table:@r712` / `::table:r712..713` (0-based @rN)
 * - `:1..20`
 */
export function parseDataSelector(rawSelector: string): DataSelector | null {
  if (!rawSelector || typeof rawSelector !== "string") return null;
  let s = rawSelector.trim();
  if (!s) return null;

  // Strip leading :: or :
  let leadingSingleColon = false;
  if (s.startsWith("::")) {
    s = s.slice(2).trim();
  } else if (s.startsWith(":")) {
    leadingSingleColon = true;
    s = s.slice(1).trim();
  }
  if (!s) return null;

  // Pure 0-based `@rN` / `rN` selector like `:@r712`, `:@r712..713`, `::@r712..@r713`, `:r712`
  const pureZeroBased = ZERO_BASED_ROW_RANGE_RE.exec(s);
  if (pureZeroBased) {
    const start = Number(pureZeroBased[1]);
    const end = pureZeroBased[2] !== undefined ? Number(pureZeroBased[2]) : start;
    return {
      predicates: [],
      range: { start, end, oneBased: false },
    };
  }

  // Pure range like `:1..20` or `0..10`
  const pureRange = RANGE_RE.exec(s);
  if (pureRange) {
    const start = Number(pureRange[1]);
    const end = Number(pureRange[2]);
    return {
      predicates: [],
      range: { start, end, oneBased: leadingSingleColon && start >= 1 },
    };
  }

  let table: string | undefined;
  let columns: string[] | undefined;
  const predicates: DataPredicate[] = [];
  let range: DataSelector["range"];

  // Optional trailing `:@rN` / `:@rN..M` / `:rN..M` (0-based) or `:start..end` (1-based)
  const trailingZeroBased = /^(.*?):@?r(\d+)(?:\s*(?:\.\.|-)\s*(?:@?r)?(\d+))?$/i.exec(s);
  if (trailingZeroBased) {
    s = trailingZeroBased[1]!.trim();
    const start = Number(trailingZeroBased[2]);
    const end = trailingZeroBased[3] !== undefined ? Number(trailingZeroBased[3]) : start;
    range = { start, end, oneBased: false };
  } else {
    const trailingColonRange = /^(.*?):(\d+)\s*(?:\.\.|-)\s*(\d+)$/.exec(s);
    if (trailingColonRange) {
      s = trailingColonRange[1]!.trim();
      const start = Number(trailingColonRange[2]);
      const end = Number(trailingColonRange[3]);
      range = { start, end, oneBased: start >= 1 };
    }
  }

  // Leading table identifier before `{` or `[` (or whole remaining token if bare `::boards`)
  let idx = 0;
  const tableMatch = /^([A-Za-z_$][A-Za-z0-9_$.-]*)/.exec(s);
  if (tableMatch) {
    table = tableMatch[1];
    idx = tableMatch[0].length;
  }

  while (idx < s.length) {
    while (idx < s.length && /\s/.test(s[idx]!)) idx++;
    if (idx >= s.length) break;

    const ch = s[idx]!;
    if (ch === "{") {
      const close = s.indexOf("}", idx + 1);
      if (close < 0) return null;
      const body = s.slice(idx + 1, close).trim();
      columns = body
        .split(",")
        .map((c) => c.trim())
        .filter(Boolean);
      idx = close + 1;
    } else if (ch === "[") {
      const close = findClosingBracket(s, idx);
      if (close < 0) return null;
      const body = s.slice(idx + 1, close).trim();
      const zeroBasedHit = ZERO_BASED_ROW_RANGE_RE.exec(body);
      const rangeHit = zeroBasedHit ? null : RANGE_RE.exec(body);
      if (zeroBasedHit) {
        const start = Number(zeroBasedHit[1]);
        const end = zeroBasedHit[2] !== undefined ? Number(zeroBasedHit[2]) : start;
        range = { start, end, oneBased: false };
      } else if (rangeHit) {
        const start = Number(rangeHit[1]);
        const end = Number(rangeHit[2]);
        range = { start, end, oneBased: false };
      } else {
        // Parse one or more comma/&-separated predicates like `[status=error]` or `[status=error,code>=500]`
        const parts: string[] = [];
        let cur = "";
        let q: '"' | "'" | null = null;
        for (let pi = 0; pi < body.length; pi++) {
          const chP = body[pi]!;
          if (q) {
            if (chP === "\\" && pi + 1 < body.length) {
              cur += chP + body[pi + 1]!;
              pi++;
              continue;
            }
            if (chP === q) q = null;
            cur += chP;
          } else if (chP === '"' || chP === "'") {
            q = chP;
            cur += chP;
          } else if (chP === "," || (chP === "&" && body[pi + 1] === "&")) {
            if (cur.trim()) parts.push(cur.trim());
            cur = "";
            if (chP === "&") pi++;
          } else {
            cur += chP;
          }
        }
        if (cur.trim()) parts.push(cur.trim());
        if (parts.length === 0) return null;
        for (const part of parts) {
          const pm = PREDICATE_RE.exec(part);
          if (!pm) return null;
          const rawOp = pm[2]!;
          const normOp: DataPredicate["op"] = rawOp === "==" ? "=" : rawOp === "~" ? "~=" : (rawOp as DataPredicate["op"]);
          predicates.push({
            key: pm[1]!,
            op: normOp,
            rawValue: unquotePredicateValue(pm[3]!.trim()),
          });
        }
      }
      idx = close + 1;
    } else {
      return null;
    }
  }

  if (!table && !columns && predicates.length === 0 && !range) return null;
  return { ...(table ? { table } : {}), ...(columns ? { columns } : {}), predicates, ...(range ? { range } : {}) };
}

function findClosingBracket(s: string, openIdx: number): number {
  let quote: '"' | "'" | null = null;
  for (let i = openIdx + 1; i < s.length; i++) {
    const c = s[i]!;
    if (quote) {
      if (c === "\\") {
        i++;
        continue;
      }
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === "]") {
      return i;
    }
  }
  return -1;
}

function unquotePredicateValue(val: string): string {
  if (
    val.length >= 2
    && ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))
  ) {
    const quote = val[0]!;
    const inner = val.slice(1, -1);
    let out = "";
    for (let i = 0; i < inner.length; i++) {
      const c = inner[i]!;
      if (c === "\\" && i + 1 < inner.length) {
        const next = inner[i + 1]!;
        if (next === "\\" || next === quote || next === '"' || next === "'") {
          out += next;
          i++;
          continue;
        }
        if (next === "n") { out += "\n"; i++; continue; }
        if (next === "t") { out += "\t"; i++; continue; }
        if (next === "r") { out += "\r"; i++; continue; }
      }
      out += c;
    }
    return out;
  }
  return val;
}

function toStrictFiniteNumber(val: unknown): number | null {
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (trimmed === "") return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function getDotted(obj: unknown, key: string): unknown {
  if (!isPlainObject(obj)) return undefined;
  if (key in obj) return obj[key];
  if (!key.includes(".")) return undefined;
  let cur: unknown = obj;
  for (const part of key.split(".")) {
    if (!isPlainObject(cur)) return undefined;
    cur = cur[part];
  }
  return cur;
}

function safePredicateString(actual: unknown): string {
  if (typeof actual === "string") return actual;
  if (typeof actual === "number" || typeof actual === "boolean" || typeof actual === "bigint") {
    return String(actual);
  }
  if (actual == null) return "";
  try {
    const safe = sanitizeForSerialization(actual);
    if (typeof safe === "string") return safe;
    if (typeof safe === "number" || typeof safe === "boolean" || typeof safe === "bigint") return String(safe);
    if (safe == null) return "";
    return JSON.stringify(safe) ?? "";
  } catch {
    return "";
  }
}

function matchesPredicate(row: unknown, pred: DataPredicate): boolean {
  if (!isPlainObject(row)) return false;
  const actual = getDotted(row, pred.key);
  const expectedStr = pred.rawValue;
  if (pred.op === "~=") {
    return actual !== undefined && actual !== null && safePredicateString(actual).toLowerCase().includes(expectedStr.toLowerCase());
  }
  if (pred.op === "=" || pred.op === "!=") {
    let eq = false;
    if (actual === null) eq = expectedStr === "null";
    else if (actual === undefined) eq = expectedStr === "undefined" || expectedStr === "";
    else if (typeof actual === "boolean") eq = String(actual) === expectedStr.toLowerCase();
    else if (typeof actual === "number") {
      const eNum = toStrictFiniteNumber(expectedStr);
      eq = eNum !== null && actual === eNum;
    } else eq = safePredicateString(actual) === expectedStr;
    return pred.op === "=" ? eq : !eq;
  }
  const actualNum = toStrictFiniteNumber(actual);
  const expectedNum = toStrictFiniteNumber(expectedStr);
  if (actualNum === null || expectedNum === null) return false;
  if (pred.op === ">") return actualNum > expectedNum;
  if (pred.op === ">=") return actualNum >= expectedNum;
  if (pred.op === "<") return actualNum < expectedNum;
  if (pred.op === "<=") return actualNum <= expectedNum;
  return false;
}

function elideValueIfBlob(val: unknown, threshold: number): { value: unknown; elided: boolean } {
  const safe = sanitizeForSerialization(val);
  if (typeof safe === "string") {
    if (safe.length > threshold) {
      return { value: `<${formatByteSize(safe.length)}>`, elided: true };
    }
    return { value: safe, elided: false };
  }
  if (Array.isArray(safe)) {
    try {
      const len = JSON.stringify(safe).length;
      if (len > threshold) return { value: `[${safe.length} items]`, elided: true };
    } catch {
      return { value: `[${safe.length} items]`, elided: true };
    }
    return { value: safe, elided: false };
  }
  if (isPlainObject(safe)) {
    try {
      const len = JSON.stringify(safe).length;
      if (len > threshold) return { value: `{${Object.keys(safe).length} keys}`, elided: true };
    } catch {
      return { value: `{${Object.keys(safe).length} keys}`, elided: true };
    }
    return { value: safe, elided: false };
  }
  return { value: safe, elided: false };
}

function resolveCollectionForSelector(payload: unknown, table?: string): PrimaryCollection | null {
  if (table && isPlainObject(payload)) {
    const direct = getDotted(payload, table);
    if (Array.isArray(direct) && (direct.length === 0 || isObjectArray(direct))) {
      return { tableName: table, rows: direct as Record<string, unknown>[] };
    }
    if (isPlainObject(direct) && Array.isArray(direct.items)) {
      return { tableName: table, rows: direct.items as Record<string, unknown>[] };
    }
  }
  const primary = detectPrimaryCollection(payload);
  if (primary && (!table || primary.tableName === table || table === "rows")) {
    return primary;
  }
  return primary;
}

export function sliceAndProject(
  payload: unknown,
  selectorStr?: string,
  options: { defaultPreviewRows?: number; maxRows?: number; blobThresholdBytes?: number } = {},
): ProjectedSliceResult {
  const blobThreshold = options.blobThresholdBytes ?? 200;
  const defaultPreviewRows = options.defaultPreviewRows ?? 5;
  const maxRows = options.maxRows ?? 200;

  const stripped = stripEnvelope(payload);
  const selector = selectorStr ? parseDataSelector(selectorStr) : null;
  const collection = resolveCollectionForSelector(stripped.data, selector?.table);

  const tableName = collection?.tableName ?? selector?.table ?? "rows";
  const allRows = collection?.rows ?? [];
  const partial = extractPartialSignals(payload, 3);
  const digest = computeShapeDigest(collection ? { [tableName]: allRows } : stripped.data, {
    label: tableName,
    blobThresholdBytes: blobThreshold,
  });
  if (partial.banner) {
    digest.partialSignals = partial.signals;
    digest.partialBanner = partial.banner;
  }

  // Apply predicates
  const filtered = selector && selector.predicates.length > 0
    ? allRows.filter((row) => selector.predicates.every((pred) => matchesPredicate(row, pred)))
    : allRows;

  // Apply slice range
  let sliced: Record<string, unknown>[];
  let previewRowIndices: number[] | undefined;
  let anomalyPreview: AnomalyRowInfo[] | undefined;
  if (selector?.range) {
    const { start, end, oneBased } = selector.range;
    const fromIdx = oneBased ? Math.max(0, start - 1) : Math.max(0, start);
    const toIdxExclusive = oneBased ? Math.max(fromIdx, end) : Math.max(fromIdx, end + 1);
    sliced = filtered.slice(fromIdx, Math.min(toIdxExclusive, fromIdx + maxRows));
  } else if (!selectorStr) {
    const anomalyCandidates = (digest.anomalyRows ?? []).filter((a) => a.rowIndex >= 3 && a.rowIndex < filtered.length);
    if (filtered.length > defaultPreviewRows && defaultPreviewRows >= 4 && anomalyCandidates.length > 0) {
      const anomalySlots = Math.min(2, anomalyCandidates.length, defaultPreviewRows - 3);
      const headCount = defaultPreviewRows - anomalySlots;
      const picked = anomalyCandidates.filter((a) => a.rowIndex >= headCount).slice(0, anomalySlots);
      if (picked.length > 0) {
        const actualHead = defaultPreviewRows - picked.length;
        const orderedPicked = picked.slice().sort((a, b) => a.rowIndex - b.rowIndex);
        const indices: number[] = [];
        for (let i = 0; i < actualHead; i++) indices.push(i);
        for (const a of orderedPicked) indices.push(a.rowIndex);
        sliced = indices.map((idx) => filtered[idx]!);
        previewRowIndices = indices;
        anomalyPreview = orderedPicked;
      } else {
        sliced = filtered.slice(0, defaultPreviewRows);
      }
    } else {
      sliced = filtered.slice(0, defaultPreviewRows);
    }
  } else {
    sliced = filtered.slice(0, maxRows);
  }

  // Column projection + blob elision (never elide columns explicitly named in `{cols}`!)
  const explicitCols = selector?.columns && selector.columns.length > 0 ? selector.columns : null;
  const elidedSet = new Set<string>();
  const colNames = new Set<string>();

  const projectedRows: Record<string, unknown>[] = [];
  for (let i = 0; i < sliced.length; i++) {
    const row = sliced[i];
    if (!isPlainObject(row)) {
      if (explicitCols) {
        const out: Record<string, unknown> = {};
        for (const col of explicitCols) {
          out[col] = null;
          colNames.add(col);
        }
        projectedRows.push(out);
      }
      continue;
    }
    const out: Record<string, unknown> = {};
    if (explicitCols) {
      for (const col of explicitCols) {
        const val = getDotted(row, col);
        if (val !== undefined) {
          out[col] = sanitizeForSerialization(val);
          colNames.add(col);
        } else {
          out[col] = null;
          colNames.add(col);
        }
      }
    } else {
      for (const [k, v] of Object.entries(row)) {
        if (v === undefined) continue;
        colNames.add(k);
        const { value: cleanVal, elided } = elideValueIfBlob(v, blobThreshold);
        if (elided) elidedSet.add(k);
        out[k] = cleanVal;
      }
    }
    projectedRows.push(out);
  }

  let gcfRowsForEncode: Record<string, unknown>[] = projectedRows;
  if (previewRowIndices && anomalyPreview && anomalyPreview.length > 0 && projectedRows.length === previewRowIndices.length) {
    const unionKeys = [...colNames];
    gcfRowsForEncode = projectedRows.map((r, idx) => {
      const out: Record<string, unknown> = { _row: `@r${previewRowIndices![idx]!}` };
      for (const k of unionKeys) {
        out[k] = k in r ? r[k] : null;
      }
      return out;
    });
  }

  const gcfBody = gcfRowsForEncode.length > 0
    ? encodeGeneric(sanitizeForSerialization({ [tableName]: gcfRowsForEncode })).trimEnd()
    : `GCF profile=generic\n## ${tableName} [0]`;

  return {
    tableName,
    totalRows: allRows.length,
    matchedRows: filtered.length,
    shownRows: projectedRows.length,
    columns: explicitCols ?? [...colNames],
    rows: projectedRows,
    gcf: gcfBody,
    digest,
    elidedColumns: [...elidedSet],
    ...(previewRowIndices ? { previewRowIndices } : {}),
    ...(anomalyPreview ? { anomalyPreview } : {}),
    ...(partial.banner ? { partialSignals: partial.signals, partialBanner: partial.banner } : {}),
  };
}

export interface FormatReturnResult {
  text: string;
  format: "gcf" | "digest" | "json" | "text";
  digest?: ShapeDigestResult;
}

/**
 * Auto-format codemode return values for the model:
 * - Uniform `Object[]` (`>= 8` rows, or object whose primary collection is `>= 8` rows):
 *   renders lossless `@blackwell-systems/gcf` tabular output (3-5x smaller than JSON).
 * - Oversized arrays (> maxChars): returns `ShapeDigest` + GCF preview of first 20 rows.
 */
function extractNonEnvelopeSiblings(
  obj: Record<string, unknown>,
  primaryTableName: string,
): Record<string, unknown> {
  const siblings: Record<string, unknown> = {};
  const dotIdx = primaryTableName.indexOf(".");
  const primaryTopKey = dotIdx >= 0 ? primaryTableName.slice(0, dotIdx) : primaryTableName;
  const primarySubKey = dotIdx >= 0 ? primaryTableName.slice(dotIdx + 1) : undefined;
  for (const [k, v] of Object.entries(obj)) {
    if (ENVELOPE_NOISE_KEYS.has(k)) continue;
    if (k === primaryTopKey) {
      if (primarySubKey && isPlainObject(v)) {
        const nestedSibs: Record<string, unknown> = {};
        for (const [sk, sv] of Object.entries(v)) {
          if (sk === primarySubKey || ENVELOPE_NOISE_KEYS.has(sk)) continue;
          nestedSibs[sk] = sv;
        }
        if (Object.keys(nestedSibs).length > 0) {
          siblings[k] = nestedSibs;
        }
      }
      continue;
    }
    siblings[k] = v;
  }
  return siblings;
}

function formatSiblingSummary(
  siblings: Record<string, unknown>,
  maxChars: number,
  blobThresholdBytes?: number,
): string {
  const keys = Object.keys(siblings);
  if (keys.length === 0) return "";
  const pretty = JSON.stringify(siblings, null, 2);
  if (pretty.length <= maxChars) return pretty;
  const compact = JSON.stringify(siblings);
  if (compact.length <= maxChars) return compact;
  const perKeyBudget = Math.max(512, Math.floor(maxChars / keys.length));
  const lines: string[] = ["{"];
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    const v = siblings[k];
    const comma = i < keys.length - 1 ? "," : "";
    const serialized = JSON.stringify(v);
    if (serialized !== undefined && serialized.length <= perKeyBudget) {
      lines.push(`  ${JSON.stringify(k)}: ${serialized}${comma}`);
    } else if (isPlainObject(v)) {
      const subEntries: string[] = [];
      let used = 0;
      for (const [sk, sv] of Object.entries(v)) {
        const svStr = JSON.stringify(sv);
        if (svStr !== undefined && svStr.length <= Math.max(256, Math.floor(perKeyBudget / 2)) && used + svStr.length <= perKeyBudget) {
          subEntries.push(`${JSON.stringify(sk)}: ${svStr}`);
          used += svStr.length;
        } else {
          const subDigest = computeShapeDigest(sv, { label: sk, blobThresholdBytes });
          subEntries.push(`${JSON.stringify(sk)}: ${JSON.stringify(subDigest.compact)}`);
        }
      }
      lines.push(`  ${JSON.stringify(k)}: { ${subEntries.join(", ")} }${comma}`);
    } else {
      const subDigest = computeShapeDigest(v, { label: k, blobThresholdBytes });
      lines.push(`  ${JSON.stringify(k)}: ${JSON.stringify(subDigest.compact)}${comma}`);
    }
  }
  lines.push("}");
  return lines.join("\n");
}

export const VERBATIM_SMALL_RETURN_BYTES = 18_432;

export function formatReturnForModel(
  value: unknown,
  options: { minTableRows?: number; maxRows?: number; maxChars?: number; blobThresholdBytes?: number; verbatimSmallBytes?: number } = {},
): FormatReturnResult {
  const dual = unwrapDualProxy(value);
  if (dual.unwrapped) {
    value = dual.value;
  }
  const minTableRows = options.minTableRows ?? 8;
  const maxRows = options.maxRows ?? 500;
  const maxChars = options.maxChars ?? 32_768;
  const verbatimSmallBytes = options.verbatimSmallBytes ?? VERBATIM_SMALL_RETURN_BYTES;

  if (typeof value === "string") {
    return { text: value, format: "text" };
  }
  if (typeof value === "bigint") {
    return { text: `${value.toString()}n`, format: "text" };
  }
  if (value === null || value === undefined || typeof value !== "object") {
    return { text: String(value), format: "text" };
  }

  const safeValue = sanitizeForSerialization(value);
  if (typeof safeValue === "string") {
    return { text: safeValue, format: "text" };
  }

  const partial = extractPartialSignals(safeValue, 3);
  const withPartialBanner = (body: string): string => (partial.banner ? `${partial.banner}\n${body}` : body);

  // Small return values (<= 12 KB full JSON) stay verbatim instead of collapsing fields to `<280B>` placeholders.
  const verbatimCap = Math.min(verbatimSmallBytes, maxChars);
  if (verbatimCap > 0 && estimateValueBytes(safeValue) <= verbatimCap * 2) {
    const rawJson = JSON.stringify(safeValue, null, 2);
    if (typeof rawJson === "string" && Buffer.byteLength(rawJson, "utf8") <= verbatimCap) {
      return { text: withPartialBanner(rawJson), format: "json" };
    }
  }

  const hasMultilineProseBlob = (rows: Record<string, unknown>[]): boolean => {
    const lim = Math.min(rows.length, 64);
    for (let i = 0; i < lim; i++) {
      const r = rows[i];
      if (!isPlainObject(r)) continue;
      for (const v of Object.values(r)) {
        if (typeof v === "string" && v.length > 120 && (v.includes("\n") || v.includes("|"))) return true;
      }
    }
    return false;
  };

  // Case 1: Direct uniform Object[] with >= minTableRows
  if (Array.isArray(safeValue) && safeValue.length >= minTableRows && isObjectArray(safeValue)) {
    const digest = computeShapeDigest(safeValue, { blobThresholdBytes: options.blobThresholdBytes });
    if (safeValue.length <= maxRows && !hasMultilineProseBlob(safeValue)) {
      const gcf = encodeGeneric(safeValue).trimEnd();
      if (gcf.length <= maxChars) {
        return { text: withPartialBanner(gcf), format: "gcf", digest };
      }
    }
    const preview = sliceAndProject(safeValue, undefined, {
      defaultPreviewRows: 20,
      blobThresholdBytes: options.blobThresholdBytes ?? 640,
    });
    const anomalyLine = preview.anomalyPreview && preview.anomalyPreview.length > 0
      ? `\nPreview anomalies: ${preview.anomalyPreview.map((a) => `@r${a.rowIndex} (${a.reasons.slice(0, 3).join(", ")})`).join("; ")}`
      : "";
    const shownCount = Math.min(preview.shownRows, safeValue.length);
    return {
      text: withPartialBanner(`${digest.compact}\n${preview.gcf}${anomalyLine}\n...showing ${shownCount} of ${safeValue.length} rows`),
      format: "digest",
      digest,
    };
  }

  // Case 2: Object containing a dominant uniform Object[] >= minTableRows
  if (isPlainObject(safeValue)) {
    const primary = detectPrimaryCollection(safeValue);
    if (primary && primary.rows.length >= minTableRows) {
      const digest = computeShapeDigest(safeValue, { blobThresholdBytes: options.blobThresholdBytes });
      if (primary.rows.length <= maxRows && !hasMultilineProseBlob(primary.rows)) {
        const gcf = encodeGeneric(safeValue).trimEnd();
        if (gcf.length <= maxChars) {
          return { text: withPartialBanner(gcf), format: "gcf", digest };
        }
      }
      const preview = sliceAndProject(safeValue, undefined, {
        defaultPreviewRows: 20,
        blobThresholdBytes: options.blobThresholdBytes ?? 640,
      });
      const anomalyLine = preview.anomalyPreview && preview.anomalyPreview.length > 0
        ? `\nPreview anomalies: ${preview.anomalyPreview.map((a) => `@r${a.rowIndex} (${a.reasons.slice(0, 3).join(", ")})`).join("; ")}`
        : "";
      const shownCount = Math.min(preview.shownRows, primary.rows.length);
      const siblings = extractNonEnvelopeSiblings(safeValue, primary.tableName);
      const siblingBudget = Math.max(2048, Math.floor(maxChars * 0.45));
      const siblingBlock = formatSiblingSummary(siblings, siblingBudget, options.blobThresholdBytes);
      const arrayBlock = `${digest.compact}\n${preview.gcf}${anomalyLine}\n...showing ${shownCount} of ${primary.rows.length} rows`;
      const combined = siblingBlock ? `${siblingBlock}\n\n${arrayBlock}` : arrayBlock;
      return {
        text: withPartialBanner(combined),
        format: "digest",
        digest,
      };
    }
  }

  const json = JSON.stringify(safeValue, null, 2);
  if (json.length > maxChars) {
    const digest = computeShapeDigest(safeValue, { blobThresholdBytes: options.blobThresholdBytes, totalBytes: json.length });
    return { text: withPartialBanner(digest.compact), format: "digest", digest };
  }
  return { text: withPartialBanner(json), format: "json" };
}

// ---------------------------------------------------------------------------
// Layer D — Scalar-First Headered `.tsv` Generator
// ---------------------------------------------------------------------------

export const TSV_EAGER_MAX_BYTES = 4 * 1024 * 1024;

const SCALAR_FIRST_PRIORITY = [
  "path",
  "file",
  "filePath",
  "line",
  "lineStart",
  "lineEnd",
  "start",
  "end",
  "symbol",
  "name",
  "id",
  "slug",
  "kind",
  "type",
  "status",
  "score",
  "rank",
  "count",
  "country",
  "active",
  "url",
  "title",
];

const FREE_TEXT_LAST_KEYS = new Set([
  "text",
  "snippet",
  "preview",
  "body",
  "content",
  "description",
  "summary",
  "message",
  "rawHtml",
  "rawHtmlBlob",
  "html",
  "stdout",
  "stderr",
  "thinking",
]);

export function shouldGenerateTsvEagerly(byteLength: number): boolean {
  return byteLength <= TSV_EAGER_MAX_BYTES;
}

export function orderTsvColumns(rows: Record<string, unknown>[]): string[] {
  if (rows.length === 0) return [];
  const allKeys: string[] = [];
  const firstSeenRow = new Map<string, number>();

  // Scan ALL rows (0..rows.length-1) so late-introduced keys are never dropped.
  for (let i = 0; i < rows.length; i++) {
    if (!(i in rows)) continue;
    const r = rows[i];
    if (!isPlainObject(r)) continue;
    for (const k of Object.keys(r)) {
      if (!firstSeenRow.has(k)) {
        firstSeenRow.set(k, i);
        allKeys.push(k);
      }
    }
  }

  // Classify each column as scalar vs free-text/complex using a fast 64-row window from its first appearance.
  const avgLen = new Map<string, number>();
  const isComplex = new Map<string, boolean>();
  for (const k of allKeys) {
    let total = 0;
    let count = 0;
    let complex = false;
    const startIdx = firstSeenRow.get(k) ?? 0;
    const endIdx = Math.min(rows.length, startIdx + 64);
    for (let i = startIdx; i < endIdx; i++) {
      const r = rows[i];
      if (!isPlainObject(r)) continue;
      const v = r[k];
      if (v === undefined || v === null) continue;
      const safeV = typeof v === "object" ? sanitizeForSerialization(v) : v;
      if (typeof safeV === "object" && safeV !== null) {
        complex = true;
      } else if (typeof safeV === "string") {
        total += safeV.length;
        count++;
      }
    }
    avgLen.set(k, count > 0 ? total / count : 0);
    isComplex.set(k, complex);
  }

  const priorityScalars: string[] = [];
  const otherScalars: string[] = [];
  const freeTextLast: string[] = [];

  const priorityRank = new Map(SCALAR_FIRST_PRIORITY.map((k, idx) => [k, idx]));

  for (const k of allKeys) {
    const isFree = FREE_TEXT_LAST_KEYS.has(k) || isComplex.get(k) || (avgLen.get(k) ?? 0) > 120;
    if (isFree) {
      freeTextLast.push(k);
    } else if (priorityRank.has(k)) {
      priorityScalars.push(k);
    } else {
      otherScalars.push(k);
    }
  }

  priorityScalars.sort((a, b) => (priorityRank.get(a) ?? 999) - (priorityRank.get(b) ?? 999));
  return [...priorityScalars, ...otherScalars, ...freeTextLast];
}

export function escapeTsvCell(val: unknown): string {
  if (val === null || val === undefined) return "";
  const safe = sanitizeForSerialization(val);
  let str: string;
  if (safe === null || safe === undefined) {
    str = "";
  } else if (typeof safe === "object") {
    try {
      str = JSON.stringify(safe);
    } catch {
      str = String(safe);
    }
  } else {
    str = String(safe);
  }
  return str.replace(/\t/g, "\\t").replace(/\r/g, "\\r").replace(/\n/g, "\\n");
}

export function generateTsv(
  rows: Record<string, unknown>[],
  explicitColumns?: string[],
): { tsv: string; columns: string[]; rowCount: number } {
  if (rows.length === 0) {
    return { tsv: "", columns: explicitColumns ?? [], rowCount: 0 };
  }
  const columns = explicitColumns && explicitColumns.length > 0 ? explicitColumns : orderTsvColumns(rows);
  if (columns.length === 0) {
    return { tsv: "", columns: [], rowCount: 0 };
  }
  const lines: string[] = [columns.join("\t")];
  let emitted = 0;
  for (let i = 0; i < rows.length; i++) {
    if (!(i in rows)) continue;
    const row = rows[i];
    if (!isPlainObject(row)) continue;
    const cells = new Array<string>(columns.length);
    for (let c = 0; c < columns.length; c++) {
      cells[c] = escapeTsvCell(row[columns[c]!]);
    }
    lines.push(cells.join("\t"));
    emitted++;
  }
  if (emitted === 0) {
    return { tsv: "", columns, rowCount: 0 };
  }
  return { tsv: `${lines.join("\n")}\n`, columns, rowCount: emitted };
}
