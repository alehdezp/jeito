import { encodeGeneric, type GenericOptions } from "@blackwell-systems/gcf";

const IMPORTANT_KEYS = [
  "status", "summary", "decision_summary", "workflow", "title", "name", "kind", "target", "path", "file", "files", "representative_file", "representative_files", "file_path", "doc_path", "source_file",
  "change_plan", "debug_triage", "test_plan", "review", "impact", "review_context", "signal", "diagnostics", "artifact_quality", "warning",
  "scope_drift", "risk_score", "review_priorities", "review_guidance", "context_savings", "changed_files", "changed_functions", "test_gaps", "changed_nodes", "impacted_nodes", "impacted_files",
  "direct_target_evidence", "relationships_to_check", "changed_context_evidence", "tests_found", "test_gaps_or_absence_warnings", "target_summary", "suspected_target_summary", "likely_edit_boundary", "dependencies_to_understand", "dependents_to_protect", "tests_or_test_evidence", "possible_entry_points_or_callers", "downstream_dependencies_or_callees", "relevant_tests_or_missing_test_evidence", "known_test_candidates", "prospective_impact", "regression_context", "affected_flows", "affected_flows_to_validate", "risk_prioritized_validation_order", "command_policy", "evidence_locations",
  "native_components", "communities", "flows", "relationship_edges", "relationships", "results", "nodes", "edges", "steps", "metadata",
  "id", "node_id", "entry_point_id", "qualified_name", "import_target", "importer", "source", "line", "line_start", "line_end", "start", "end", "reason", "score", "rank", "confidence", "confidence_tier", "criticality", "node_count", "file_count", "depth", "step_count", "steps_truncated", "provenance", "snippet",
];

const IMPORTANT_RANK = new Map(IMPORTANT_KEYS.map((key, idx) => [key, idx]));

const VISIBLE_EMPTY_ARRAY_KEYS = new Set([
  "direct_target_evidence",
  "relationships_to_check",
  "changed_context_evidence",
  "tests_found",
  "test_gaps_or_absence_warnings",
  "likely_edit_boundary",
  "dependencies_to_understand",
  "dependents_to_protect",
  "tests_or_test_evidence",
  "possible_entry_points_or_callers",
  "downstream_dependencies_or_callees",
  "relevant_tests_or_missing_test_evidence",
  "known_test_candidates",
  "test_gaps",
  "affected_flows",
  "affected_flows_to_validate",
  "risk_prioritized_validation_order",
  "evidence_locations",
]);

const MAX_GCF_SANITIZE_DEPTH = 32;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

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
  if (t === "symbol" || t === "function") return String(val);
  if (depth >= MAX_GCF_SANITIZE_DEPTH) return "[MaxDepth]";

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
        if (sv !== undefined) out[safePredicateStringGcf(mk)] = sv;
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
  const limit = Math.min(v.length, 16);
  let objCount = 0;
  for (let i = 0; i < limit; i++) {
    if (i in v && isPlainObject(v[i])) objCount++;
  }
  return objCount > 0 && objCount * 2 >= limit;
}

function sortKeysByImportance(keys: string[]): string[] {
  return [...keys].sort((a, b) => {
    const ra = IMPORTANT_RANK.get(a);
    const rb = IMPORTANT_RANK.get(b);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return 0;
  });
}

interface TruncationNote {
  key: string;
  shown: number;
  total: number;
}

function normalizeForGcf(
  value: unknown,
  maxRows: number,
  truncations: TruncationNote[],
  key?: string,
  depth = 0,
): unknown {
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    const total = value.length;
    const sliced = Number.isFinite(maxRows) && total > maxRows ? value.slice(0, maxRows) : value;
    if (sliced.length < total && key) {
      truncations.push({ key, shown: sliced.length, total });
    }
    if (isObjectArray(sliced)) {
      // Order columns consistently across rows so @blackwell-systems/gcf emits priority columns first.
      const colSet = new Set<string>();
      for (let i = 0; i < sliced.length; i++) {
        const row = sliced[i];
        if (!isPlainObject(row)) continue;
        for (const k of Object.keys(row)) {
          if (row[k] !== undefined) colSet.add(k);
        }
      }
      const orderedCols = sortKeysByImportance([...colSet]);
      const mapped: unknown[] = [];
      for (let i = 0; i < sliced.length; i++) {
        const row = sliced[i];
        if (!isPlainObject(row)) {
          mapped.push(normalizeForGcf(row, maxRows, truncations, undefined, depth + 1));
          continue;
        }
        const out: Record<string, unknown> = {};
        for (const col of orderedCols) {
          if (row[col] !== undefined) {
            out[col] = normalizeForGcf(row[col], maxRows, truncations, col, depth + 1);
          }
        }
        mapped.push(out);
      }
      return mapped;
    }
    const mapped: unknown[] = [];
    for (let i = 0; i < sliced.length; i++) {
      mapped.push(normalizeForGcf(i in sliced ? sliced[i] : null, maxRows, truncations, undefined, depth + 1));
    }
    return mapped;
  }

  if (!isPlainObject(value)) {
    return sanitizeForSerialization(value);
  }

  const obj = value;
  const ordered = sortKeysByImportance(Object.keys(obj));
  const out: Record<string, unknown> = {};
  for (const k of ordered) {
    const v = obj[k];
    if (v === undefined) continue;
    if (Array.isArray(v) && v.length === 0 && !VISIBLE_EMPTY_ARRAY_KEYS.has(k)) {
      continue;
    }
    out[k] = normalizeForGcf(v, maxRows, truncations, k, depth + 1);
  }
  return out;
}

function applyTruncationAnnotations(gcf: string, truncations: TruncationNote[]): string {
  if (truncations.length === 0) return gcf;
  const lines = gcf.split("\n");
  for (const note of truncations) {
    const escapedKey = note.key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const headerRe = new RegExp(`^(\\s*## ${escapedKey} )\\[${note.shown}\\](\\{.*\\})?$`);
    for (let i = 0; i < lines.length; i++) {
      const m = headerRe.exec(lines[i]!);
      if (!m) continue;
      lines[i] = `${m[1]}[${note.total}]${m[2] ?? ""}`;
      // Find end of this table's rows (next blank/section/header or EOF)
      const insertAt = Math.min(lines.length, i + 1 + note.shown);
      lines.splice(insertAt, 0, `...truncated ${note.total - note.shown} of ${note.total}`);
      break;
    }
  }
  return lines.join("\n");
}

/**
 * Lossless official `@blackwell-systems/gcf` encoder (zero row/column truncation).
 */
export function encodeLosslessGcf(data: unknown, opts?: GenericOptions): string {
  return encodeGeneric(sanitizeForSerialization(data), opts).trimEnd();
}

export interface EncodeGenericGcfOptions extends GenericOptions {
  /** Maximum rows per array (default: 80 for legacy navigation compat; pass `Infinity` or `lossless: true` for unbounded). */
  maxRows?: number;
  /** Disable all row truncation and encode losslessly via `@blackwell-systems/gcf`. */
  lossless?: boolean;
}

/**
 * Encode backend or structured JSON into official `@blackwell-systems/gcf` generic format.
 * Preserves semantic key ordering (`IMPORTANT_KEYS`), omits `undefined` fields,
 * and shows explicit empty workflow arrays (`VISIBLE_EMPTY_ARRAY_KEYS`).
 */
export function encodeGenericGCFormat(data: unknown, options: EncodeGenericGcfOptions = {}): string {
  const maxRows = options.lossless ? Infinity : (options.maxRows ?? 80);
  const truncations: TruncationNote[] = [];
  const sanitized = sanitizeForSerialization(data);
  const prepared = normalizeForGcf(sanitized, maxRows, truncations);
  const encoded = encodeGeneric(prepared, { noFlatten: options.noFlatten ?? true }).trimEnd();
  return applyTruncationAnnotations(encoded, truncations);
}

// ---------------------------------------------------------------------------
// Standalone Anti-Blob Data View Engine (for `read` on `$S/rN` & large JSON/JSONL)
// ---------------------------------------------------------------------------

const PROVIDER_NOISE_KEYS = new Set(["tinyfishResult", "tinyfish", "serper", "exa", "tavily"]);
const WRAPPER_NOISE_KEYS = new Set([
  "ok", "status", "text", "rawText", "textFilesComplete", "seen", "__seen",
  "logPath", "recovery", "teePath", ...PROVIDER_NOISE_KEYS,
]);

const KNOWN_DATA_COLLECTION_PATHS: ReadonlyArray<{ path: readonly string[]; name: string }> = [
  { path: ["matches"], name: "matches" },
  { path: ["items"], name: "items" },
  { path: ["hits"], name: "hits" },
  { path: ["results"], name: "results" },
  { path: ["callers", "items"], name: "callers" },
  { path: ["commits"], name: "commits" },
  { path: ["elements"], name: "elements" },
  { path: ["entries"], name: "entries" },
  { path: ["records"], name: "records" },
  { path: ["rows"], name: "rows" },
  { path: ["files"], name: "files" },
];

export interface DataCollection {
  tableName: string;
  rows: Record<string, unknown>[];
}

export interface DataColumnShape {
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

export interface DataSparseColumnInfo {
  name: string;
  count: number;
  firstRow: number;
}

export interface DataAnomalyRowInfo {
  rowIndex: number;
  score: number;
  reasons: string[];
}

export interface DataShapeDigest {
  tableName: string;
  rowCount: number;
  scannedRows?: number;
  sampled?: boolean;
  columns: DataColumnShape[];
  blobColumns: string[];
  sparseColumns?: DataSparseColumnInfo[];
  anomalyRows?: DataAnomalyRowInfo[];
  partialSignals?: string[];
  partialBanner?: string;
  compact: string;
}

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

export interface DataSliceProjection {
  tableName: string;
  totalRows: number;
  matchedRows: number;
  shownRows: number;
  columns: string[];
  rows: Record<string, unknown>[];
  gcf: string;
  digest: DataShapeDigest;
  elidedColumns: string[];
  previewRowIndices?: number[];
  anomalyPreview?: DataAnomalyRowInfo[];
  partialSignals?: string[];
  partialBanner?: string;
}

/**
 * Recursively hoist completeness/pagination signals at depth <= 3 onto a
 * mandatory `⚠ PARTIAL:` banner so nested `meta.complete: false`, `nextCursor`,
 * `hasMore`, `truncated`, or `closureComplete: false` never vanish silently.
 */
export function extractDataPartialSignals(payload: unknown, maxDepth = 3): { signals: string[]; banner?: string } {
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

function formatByteLen(bytes: number): string {
  if (bytes < 1024) return `${Math.round(bytes)}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)}MB`;
}

function classifyType(v: unknown): DataColumnShape["type"] {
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

export function stripDataEnvelope(payload: unknown): unknown {
  if (!isPlainObject(payload)) return payload;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (WRAPPER_NOISE_KEYS.has(k)) continue;
    out[k] = v;
  }
  return out;
}

export function detectPrimaryDataCollection(value: unknown): DataCollection | null {
  if (Array.isArray(value)) {
    if (value.length === 0) return { tableName: "rows", rows: [] };
    if (isObjectArray(value)) return { tableName: "rows", rows: value };
    return null;
  }
  if (!isPlainObject(value)) return null;

  for (const candidate of KNOWN_DATA_COLLECTION_PATHS) {
    let cur: unknown = value;
    for (const seg of candidate.path) {
      cur = isPlainObject(cur) ? cur[seg] : undefined;
    }
    if (isObjectArray(cur)) return { tableName: candidate.name, rows: cur };
  }

  let best: DataCollection | null = null;
  for (const [k, v] of Object.entries(value)) {
    if (isObjectArray(v)) {
      if (!best || v.length > best.rows.length) best = { tableName: k, rows: v };
    } else if (isPlainObject(v)) {
      for (const [subK, subV] of Object.entries(v)) {
        if (isObjectArray(subV)) {
          if (!best || subV.length > best.rows.length) best = { tableName: `${k}.${subK}`, rows: subV };
        }
      }
    }
  }
  return best;
}

export function parseJsonOrJsonl(rawText: string, ext: string): { ok: true; value: unknown; isJsonl: boolean } | { ok: false } {
  const trimmed = rawText.trim();
  if (!trimmed) return { ok: false };
  const lowerExt = ext.toLowerCase();
  if (lowerExt === ".jsonl" || lowerExt === ".ndjson") {
    const rows: unknown[] = [];
    for (const line of trimmed.split(/\r?\n/)) {
      const l = line.trim();
      if (!l) continue;
      try {
        rows.push(JSON.parse(l));
      } catch {
        return { ok: false };
      }
    }
    return rows.length > 0 ? { ok: true, value: rows, isJsonl: true } : { ok: false };
  }
  try {
    return { ok: true, value: JSON.parse(trimmed), isJsonl: false };
  } catch {
    // Try JSONL fallback if extensionless (e.g. session artifact)
    if (!lowerExt || lowerExt === ".json") {
      const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0);
      if (lines.length >= 2) {
        const rows: unknown[] = [];
        for (const line of lines) {
          try {
            rows.push(JSON.parse(line));
          } catch {
            return { ok: false };
          }
        }
        return { ok: true, value: rows, isJsonl: true };
      }
    }
    return { ok: false };
  }
}

function estimateDataValueBytes(v: unknown, depth = 0): number {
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
      sum += estimateDataValueBytes(v[i], depth + 1) + 1;
      if (sum > 65_536) return sum + (len - i - 1) * 4;
    }
    return sum;
  }
  let sum = 2;
  const obj = v as Record<string, unknown>;
  for (const k in obj) {
    if (Object.prototype.hasOwnProperty.call(obj, k)) {
      sum += k.length + 4 + estimateDataValueBytes(obj[k], depth + 1);
      if (sum > 65_536) return sum;
    }
  }
  return sum;
}

function computeDataMedian(samples: number[]): number {
  if (samples.length === 0) return 0;
  const sorted = samples.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

function buildDataSampleIndices(rowCount: number, maxSampleRows: number): number[] {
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

export function computeDataShapeDigest(
  value: unknown,
  options: { label?: string; blobThresholdBytes?: number; maxSampleRows?: number; maxCols?: number } = {},
): DataShapeDigest {
  const blobThreshold = options.blobThresholdBytes ?? 200;
  const maxSampleRows = options.maxSampleRows ?? 10_000;
  const maxCols = options.maxCols ?? 8;
  const partial = extractDataPartialSignals(value, 3);
  const primary = detectPrimaryDataCollection(value);

  if (!primary) {
    if (isPlainObject(value)) {
      const keys = Object.keys(value);
      const parts = keys.slice(0, maxCols).map((k) => {
        const v = value[k];
        if (typeof v === "string" && v.length > blobThreshold) return `${k}:str(~${formatByteLen(v.length)})`;
        if (Array.isArray(v)) return `${k}:arr[${v.length}]`;
        return `${k}:${classifyType(v)}`;
      });
      const hiddenKeys = keys.slice(maxCols);
      const overflow = hiddenKeys.length > 0 ? `, +${hiddenKeys.length} cols: ${hiddenKeys.join(", ")}` : "";
      return {
        tableName: options.label ?? "object",
        rowCount: 1,
        scannedRows: 1,
        sampled: false,
        columns: [],
        blobColumns: keys.filter((k) => typeof value[k] === "string" && (value[k] as string).length > blobThreshold),
        ...(partial.banner ? { partialSignals: partial.signals, partialBanner: partial.banner } : {}),
        compact: `{${parts.join(", ")}${overflow}}`,
      };
    }
    return {
      tableName: options.label ?? "value",
      rowCount: Array.isArray(value) ? value.length : 1,
      scannedRows: Array.isArray(value) ? value.length : 1,
      sampled: false,
      columns: [],
      blobColumns: [],
      compact: Array.isArray(value) ? `${options.label ?? "items"}[${value.length}]` : classifyType(value),
    };
  }

  const { tableName, rows } = primary;
  const rowCount = rows.length;
  if (rowCount === 0) {
    return { tableName, rowCount: 0, scannedRows: 0, sampled: false, columns: [], blobColumns: [], compact: `${tableName}[0]{}` };
  }

  const sampleIndices = buildDataSampleIndices(rowCount, maxSampleRows);
  const isSampled = sampleIndices.length < rowCount;
  const sizeSampleStep = Math.max(1, Math.floor(sampleIndices.length / 256));

  interface DataColAcc {
    name: string;
    types: Set<DataColumnShape["type"]>;
    typeCounts: Map<DataColumnShape["type"], number>;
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
  const accs = new Map<string, DataColAcc>();
  const presentInAllSoFar: DataColAcc[] = [];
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
      if (PROVIDER_NOISE_KEYS.has(k)) continue;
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

      const t = classifyType(v);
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
        const b = estimateDataValueBytes(v);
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
        if (t === "bool" && typeof v === "boolean") {
          const bkey = v ? "true" : "false";
          const prev = acc.valueCounts.get(bkey);
          if (prev) prev.count++;
          else acc.valueCounts.set(bkey, { count: 1, firstRow: rowIdx });
        }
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

  const medianRowBytes = computeDataMedian(rowByteSamples);
  const columns: DataColumnShape[] = [];
  const blobColumns: string[] = [];
  const sparseColumns: DataSparseColumnInfo[] = [];
  const rareValueLookup = new Map<string, Set<string>>();
  let hasAnyAnomalySignal = false;

  for (const col of colOrder) {
    const acc = accs.get(col)!;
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

    const type: DataColumnShape["type"] =
      acc.types.size === 0 ? "null" : acc.types.size === 1 ? [...acc.types][0]! : "mixed";

    const totalNanCount = nonFiniteStrAsNum ? acc.nanCount + acc.nanStrCount : acc.nanCount;
    const firstNanRow = nonFiniteStrAsNum
      ? (acc.firstNanRow >= 0 && acc.firstNanStrRow >= 0 ? Math.min(acc.firstNanRow, acc.firstNanStrRow) : Math.max(acc.firstNanRow, acc.firstNanStrRow))
      : acc.firstNanRow;
    const totalInfCount = nonFiniteStrAsNum ? acc.infCount + acc.infStrCount : acc.infCount;
    const firstInfRow = nonFiniteStrAsNum
      ? (acc.firstInfRow >= 0 && acc.firstInfStrRow >= 0 ? Math.min(acc.firstInfRow, acc.firstInfStrRow) : Math.max(acc.firstInfRow, acc.firstInfStrRow))
      : acc.firstInfRow;

    const shape: DataColumnShape = {
      name: col,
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
      sparseColumns.push({ name: col, count: acc.presentCount, firstRow: acc.firstPresentRow });
      hasAnyAnomalySignal = true;
    }
    if (acc.nullCount > 0 && type !== "null") hasAnyAnomalySignal = true;
    if (!isSparse && missingCount > 0) hasAnyAnomalySignal = true;
    if (totalNanCount > 0 || totalInfCount > 0 || type === "mixed") hasAnyAnomalySignal = true;

    if (type === "str" && acc.strCount > 0) {
      const avg = Math.round(acc.strBytesSum / acc.strCount);
      const med = computeDataMedian(acc.sizeSamples);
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
        blobColumns.push(col);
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
            rareValueLookup.set(col, rareSet);
            hasAnyAnomalySignal = true;
          }
        }
      }
    } else if (type === "num" && acc.finiteNumCount > 0) {
      shape.min = acc.min;
      shape.max = acc.max;
    } else if (type === "bool" && acc.valueCounts.size === 2) {
      const boolTotal = acc.typeCounts.get("bool") ?? acc.presentCount;
      const sortedBool = [...acc.valueCounts.entries()]
        .map(([val, info]) => ({ value: val, count: info.count, firstRow: info.firstRow }))
        .sort((a, b) => b.count - a.count || a.firstRow - b.firstRow);
      shape.uniqueCount = 2;
      shape.topValues = sortedBool.slice(0, 1);
      const minority = sortedBool[1]!;
      const rareThreshold = Math.max(2, Math.floor(boolTotal * 0.05));
      if (boolTotal >= 5 && minority.count <= rareThreshold && minority.count < sortedBool[0]!.count) {
        shape.rareValues = [minority];
        rareValueLookup.set(col, new Set([minority.value]));
        hasAnyAnomalySignal = true;
      }
    } else if ((type === "obj" || type === "arr") && acc.objCount > 0) {
      const avg = Math.round(acc.objBytesSum / acc.objCount);
      const med = computeDataMedian(acc.sizeSamples);
      let exactMax = acc.maxBytes;
      if (acc.maxBytesRow >= 0 && acc.maxBytes > blobThreshold) {
        try {
          const maxVal = rows[acc.maxBytesRow]?.[col];
          if (maxVal !== undefined) {
            exactMax = JSON.stringify(sanitizeForSerialization(maxVal)).length;
          }
        } catch {}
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
        blobColumns.push(col);
      }
    }
    columns.push(shape);
  }

  let anomalyRows: DataAnomalyRowInfo[] | undefined;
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
    const scored: DataAnomalyRowInfo[] = [];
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
        } else if (rareSet && typeof v === "boolean" && rareSet.has(String(v))) {
          score += 35;
          reasons.push(`rare:${col.name}=${String(v)}`);
        }
        if (col.isSizeOutlier && col.medBytes !== undefined && col.medBytes > 0) {
          const b = typeof v === "string" ? v.length : estimateDataValueBytes(v);
          if (b > blobThreshold && b >= col.medBytes * 4) {
            score += 40;
            const dispBytes = rowIdx === col.maxBytesRow && col.maxBytes ? col.maxBytes : b;
            reasons.push(`size:${col.name} ${formatByteLen(dispBytes)}`);
          }
        }
        if (col.type === "mixed") {
          const acc = accs.get(col.name);
          const t = classifyType(v);
          const tCount = acc?.typeCounts.get(t) ?? 0;
          if (acc && tCount > 0 && tCount < sampledCount * 0.1) {
            score += 25;
            reasons.push(`type:${col.name}=${t}`);
          }
        }
      }
      if (score > 0 && medianRowBytes > 0) {
        const rb = estimateDataValueBytes(row);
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

  const populatedCols = columns.filter((c) => !c.isSparse);
  const isAnomalousCol = (c: DataColumnShape): boolean => Boolean(
    (c.nullCount && c.nullCount > 0 && c.type !== "null")
    || (c.missingCount && c.missingCount > 0)
    || (c.nanCount && c.nanCount > 0)
    || (c.infCount && c.infCount > 0)
    || c.isSizeOutlier
    || (c.rareValues && c.rareValues.length > 0)
    || c.type === "mixed",
  );
  const anomalousCols = populatedCols.filter(isAnomalousCol);
  const effectiveMaxCols = Math.min(12, Math.max(maxCols, anomalousCols.length + 2));
  const shownSet = new Set<string>();
  const shownCols: DataColumnShape[] = [];
  const addCol = (c: DataColumnShape) => {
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
      return `${c.name}:${c.type}(med ${formatByteLen(c.medBytes)}, max ${formatByteLen(c.maxBytes)} @r${c.maxBytesRow}${noteSuffix})`;
    }
    if (c.isBlob && c.avgBytes !== undefined) {
      return `${c.name}:${c.type}(~${formatByteLen(c.avgBytes)}${noteSuffix})`;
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
    if (c.type === "bool" && c.rareValues && c.rareValues.length > 0 && c.topValues && c.topValues.length > 0) {
      const head = c.topValues[0]!;
      const rare = c.rareValues[0]!;
      return `${c.name}:bool(${head.value}:${head.count}, rare:${rare.value}:${rare.count} @r${rare.firstRow}${noteSuffix})`;
    }
    return notes.length > 0 ? `${c.name}:${c.type}(${notes.join(", ")})` : `${c.name}:${c.type}`;
  });
  const hiddenCols = populatedCols.filter((c) => !shownSet.has(c.name)).map((c) => c.name);
  const omitted = hiddenCols.length;
  const hiddenSuffix = omitted > 0 ? `, +${omitted} cols: ${hiddenCols.join(", ")}` : "";
  const sampledBadge = isSampled ? ` [sampled ${sampledCount}/${rowCount}]` : "";
  const sparseSorted = sparseColumns.slice().sort((a, b) => a.count - b.count || a.firstRow - b.firstRow);
  const sparseAlert = sparseSorted.length > 0
    ? ` | sparse: ${sparseSorted.slice(0, 5).map((s) => `${s.name}(${s.count} @r${s.firstRow})`).join(", ")}${sparseSorted.length > 5 ? `, +${sparseSorted.length - 5} more` : ""}`
    : "";
  const compact = `${tableName}[${rowCount}]${sampledBadge}{${colStrings.join(", ")}${hiddenSuffix}}${sparseAlert}`;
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
  };
}

const DATA_PRED_RE = /^([A-Za-z0-9_.-]+)\s*(!=|>=|<=|~=|==|=|>|<)\s*(.+)$/;
const DATA_RANGE_RE = /^(\d+)\s*(?:\.\.|-)\s*(\d+)$/;
const DATA_ZERO_BASED_ROW_RANGE_RE = /^@?r(\d+)(?:\s*(?:\.\.|-)\s*(?:@?r)?(\d+))?$/i;

export function parseDataSelector(rawSelector: string): DataSelector | null {
  if (!rawSelector || typeof rawSelector !== "string") return null;
  let s = rawSelector.trim();
  if (!s) return null;

  let singleColon = false;
  if (s.startsWith("::")) s = s.slice(2).trim();
  else if (s.startsWith(":")) {
    singleColon = true;
    s = s.slice(1).trim();
  }
  if (!s) return null;

  const pureZeroBased = DATA_ZERO_BASED_ROW_RANGE_RE.exec(s);
  if (pureZeroBased) {
    const start = Number(pureZeroBased[1]);
    const end = pureZeroBased[2] !== undefined ? Number(pureZeroBased[2]) : start;
    return { predicates: [], range: { start, end, oneBased: false } };
  }

  const pureRange = DATA_RANGE_RE.exec(s);
  if (pureRange) {
    const start = Number(pureRange[1]);
    const end = Number(pureRange[2]);
    return { predicates: [], range: { start, end, oneBased: singleColon && start >= 1 } };
  }

  let table: string | undefined;
  let columns: string[] | undefined;
  const predicates: DataPredicate[] = [];
  let range: DataSelector["range"];

  const trailingZeroBased = /^(.*?):@?r(\d+)(?:\s*(?:\.\.|-)\s*(?:@?r)?(\d+))?$/i.exec(s);
  if (trailingZeroBased) {
    s = trailingZeroBased[1]!.trim();
    const start = Number(trailingZeroBased[2]);
    const end = trailingZeroBased[3] !== undefined ? Number(trailingZeroBased[3]) : start;
    range = { start, end, oneBased: false };
  } else {
    const trailingRange = /^(.*?):(\d+)\s*(?:\.\.|-)\s*(\d+)$/.exec(s);
    if (trailingRange) {
      s = trailingRange[1]!.trim();
      const start = Number(trailingRange[2]);
      const end = Number(trailingRange[3]);
      range = { start, end, oneBased: start >= 1 };
    }
  }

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
      columns = s.slice(idx + 1, close).split(",").map((c) => c.trim()).filter(Boolean);
      idx = close + 1;
    } else if (ch === "[") {
      const close = findClosingBracketGcf(s, idx);
      if (close < 0) return null;
      const body = s.slice(idx + 1, close).trim();
      const zeroBasedHit = DATA_ZERO_BASED_ROW_RANGE_RE.exec(body);
      const rangeHit = zeroBasedHit ? null : DATA_RANGE_RE.exec(body);
      if (zeroBasedHit) {
        const start = Number(zeroBasedHit[1]);
        const end = zeroBasedHit[2] !== undefined ? Number(zeroBasedHit[2]) : start;
        range = { start, end, oneBased: false };
      } else if (rangeHit) {
        range = { start: Number(rangeHit[1]), end: Number(rangeHit[2]), oneBased: false };
      } else {
        // Predicate bracket DSL (`[key=val]`) intentionally removed — filter rows with JS `.filter()` in REPL.
        return null;
      }
      idx = close + 1;
    } else {
      return null;
    }
  }

  if (!table && !columns && predicates.length === 0 && !range) return null;
  return { ...(table ? { table } : {}), ...(columns ? { columns } : {}), predicates, ...(range ? { range } : {}) };
}

function findClosingBracketGcf(s: string, openIdx: number): number {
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

function unquotePredicateValueGcf(val: string): string {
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

function toStrictFiniteNumberGcf(val: unknown): number | null {
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (trimmed === "") return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function safePredicateStringGcf(actual: unknown): string {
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

function evalPredicate(row: unknown, pred: DataPredicate): boolean {
  if (!isPlainObject(row)) return false;
  const actual = getDotted(row, pred.key);
  const exp = pred.rawValue;
  if (pred.op === "~=") return actual != null && safePredicateStringGcf(actual).toLowerCase().includes(exp.toLowerCase());
  if (pred.op === "=" || pred.op === "!=") {
    let eq = false;
    if (actual === null) eq = exp === "null";
    else if (actual === undefined) eq = exp === "undefined" || exp === "";
    else if (typeof actual === "boolean") eq = String(actual) === exp.toLowerCase();
    else if (typeof actual === "number") {
      const eNum = toStrictFiniteNumberGcf(exp);
      eq = eNum !== null && actual === eNum;
    } else eq = safePredicateStringGcf(actual) === exp;
    return pred.op === "=" ? eq : !eq;
  }
  const aNum = toStrictFiniteNumberGcf(actual);
  const eNum = toStrictFiniteNumberGcf(exp);
  if (aNum === null || eNum === null) return false;
  if (pred.op === ">") return aNum > eNum;
  if (pred.op === ">=") return aNum >= eNum;
  if (pred.op === "<") return aNum < eNum;
  if (pred.op === "<=") return aNum <= eNum;
  return false;
}

function elideBlob(val: unknown, threshold: number): { value: unknown; elided: boolean } {
  const safe = sanitizeForSerialization(val);
  if (typeof safe === "string") {
    return safe.length > threshold ? { value: `<${formatByteLen(safe.length)}>`, elided: true } : { value: safe, elided: false };
  }
  if (Array.isArray(safe)) {
    try {
      if (JSON.stringify(safe).length > threshold) return { value: `[${safe.length} items]`, elided: true };
    } catch {
      return { value: `[${safe.length} items]`, elided: true };
    }
    return { value: safe, elided: false };
  }
  if (isPlainObject(safe)) {
    try {
      if (JSON.stringify(safe).length > threshold) return { value: `{${Object.keys(safe).length} keys}`, elided: true };
    } catch {
      return { value: `{${Object.keys(safe).length} keys}`, elided: true };
    }
    return { value: safe, elided: false };
  }
  return { value: safe, elided: false };
}

export function projectDataSlice(
  payload: unknown,
  selectorStr?: string,
  options: { defaultPreviewRows?: number; maxRows?: number; blobThresholdBytes?: number } = {},
): DataSliceProjection {
  const blobThreshold = options.blobThresholdBytes ?? 200;
  const defaultPreviewRows = options.defaultPreviewRows ?? 5;
  const maxRows = options.maxRows ?? 200;
  const cleaned = stripDataEnvelope(payload);
  const selector = selectorStr ? parseDataSelector(selectorStr) : null;

  let collection: DataCollection | null = null;
  if (selector?.table && isPlainObject(cleaned)) {
    const direct = getDotted(cleaned, selector.table);
    if (Array.isArray(direct) && (direct.length === 0 || isObjectArray(direct))) {
      collection = { tableName: selector.table, rows: direct as Record<string, unknown>[] };
    }
  }
  if (!collection) collection = detectPrimaryDataCollection(cleaned);

  const tableName = collection?.tableName ?? selector?.table ?? "rows";
  const allRows = collection?.rows ?? [];
  const partial = extractDataPartialSignals(payload, 3);
  const digest = computeDataShapeDigest(collection ? { [tableName]: allRows } : cleaned, {
    label: tableName,
    blobThresholdBytes: blobThreshold,
  });
  if (partial.banner) {
    digest.partialSignals = partial.signals;
    digest.partialBanner = partial.banner;
  }

  const filtered = selector && selector.predicates.length > 0
    ? allRows.filter((r) => selector.predicates.every((p) => evalPredicate(r, p)))
    : allRows;

  let sliced: Record<string, unknown>[];
  let previewRowIndices: number[] | undefined;
  let anomalyPreview: DataAnomalyRowInfo[] | undefined;
  if (selector?.range) {
    const { start, end, oneBased } = selector.range;
    const fromIdx = oneBased ? Math.max(0, start - 1) : Math.max(0, start);
    const toIdx = oneBased ? Math.max(fromIdx, end) : Math.max(fromIdx, end + 1);
    sliced = filtered.slice(fromIdx, Math.min(toIdx, fromIdx + maxRows));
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

  const explicitCols = selector?.columns && selector.columns.length > 0 ? selector.columns : null;
  const elidedSet = new Set<string>();
  const colNames = new Set<string>();

  const projectedRows: Record<string, unknown>[] = [];
  for (let i = 0; i < sliced.length; i++) {
    const row = sliced[i];
    if (!isPlainObject(row)) {
      if (explicitCols) {
        const out: Record<string, unknown> = {};
        for (const c of explicitCols) {
          out[c] = null;
          colNames.add(c);
        }
        projectedRows.push(out);
      }
      continue;
    }
    const out: Record<string, unknown> = {};
    if (explicitCols) {
      for (const c of explicitCols) {
        const v = getDotted(row, c);
        out[c] = v !== undefined ? sanitizeForSerialization(v) : null;
        colNames.add(c);
      }
    } else {
      for (const [k, v] of Object.entries(row)) {
        if (v === undefined || PROVIDER_NOISE_KEYS.has(k)) continue;
        colNames.add(k);
        const { value: cleanVal, elided } = elideBlob(v, blobThreshold);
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

  const rawGcf = gcfRowsForEncode.length > 0
    ? encodeGeneric(sanitizeForSerialization({ [tableName]: gcfRowsForEncode })).trimEnd()
    : `## ${tableName} [0]`;
  const gcf = rawGcf.replace(/^GCF profile=generic\r?\n/, "");

  return {
    tableName,
    totalRows: allRows.length,
    matchedRows: filtered.length,
    shownRows: projectedRows.length,
    columns: explicitCols ?? [...colNames],
    rows: projectedRows,
    gcf,
    digest,
    elidedColumns: [...elidedSet],
    ...(previewRowIndices ? { previewRowIndices } : {}),
    ...(anomalyPreview ? { anomalyPreview } : {}),
    ...(partial.banner ? { partialSignals: partial.signals, partialBanner: partial.banner } : {}),
  };
}
