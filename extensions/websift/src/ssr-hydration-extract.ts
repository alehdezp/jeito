// Native Next.js (`__next_f.push` streaming chunks & `__NEXT_DATA__`), Nuxt, window-state,
// and JSON-LD SSR hydration dataset extractor -> Markdown tables + lossless `.data.json` sidecar.
import { createHtmlQueryHandle } from "./html-dom.ts";

export interface SsrExtractedDataset {
  source: "next_data" | "next_flight" | "nuxt" | "window_state" | "application_json" | "json_ld";
  path: string;
  columns: string[];
  rows: Array<Record<string, string | number | boolean | null>>;
  totalRows: number;
}

const NEXT_FLIGHT_PUSH_RE = /\b__next_f\s*(?:=\s*[^)]+\)\s*)?\.push\s*\(/g;
const SSR_VALUABLE_COL_RE = /^(?:rank|position|model|name|title|score|pass|pass_rate|accuracy|version|provider|org|organization|company|author|price|cost|latency|tokens|date|updated|category|benchmark|metric|status|language|tier|id|slug|label|rating|elo|overall|avg|average|total|count)$/i;
const SSR_NOISE_KEY_SET = new Set([
  "__typename", "children", "className", "style", "dangerouslySetInnerHTML",
  "chunks", "async", "crossOrigin", "nonce", "integrity", "rel", "as", "fetchPriority",
]);

function extractBalancedJsonLiteral(src: string, startIdx: number): { literal: string; endIdx: number } | undefined {
  let i = startIdx;
  while (i < src.length && /\s/.test(src[i]!)) i++;
  const open = src[i];
  if (open !== "{" && open !== "[") return undefined;
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let j = i; j < src.length; j++) {
    const ch = src[j]!;
    if (inString) {
      if (escaped) { escaped = false; continue; }
      if (ch === "\\") { escaped = true; continue; }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === open) {
      depth++;
    } else if (ch === close) {
      depth--;
      if (depth === 0) return { literal: src.slice(i, j + 1), endIdx: j + 1 };
    }
  }
  return undefined;
}

function parseCombinedNextFlightStream(stream: string): Record<string, unknown> | undefined {
  const trimmed = stream.trim();
  if (!trimmed) return undefined;
  const records: Record<string, unknown> = {};
  let parsedAny = false;
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const colon = line.indexOf(":");
    if (colon <= 0 || colon > 16) continue;
    const key = line.slice(0, colon);
    if (!/^[0-9a-zA-Z]+$/.test(key)) continue;
    let val = line.slice(colon + 1).trim();
    if (/^[A-Z]{1,2}[\[{]/.test(val)) {
      const braceIdx = val.search(/[\[{]/);
      if (braceIdx > 0) val = val.slice(braceIdx);
    }
    if (val.startsWith("{") || val.startsWith("[") || val.startsWith('"')) {
      try {
        records[key] = JSON.parse(val);
        parsedAny = true;
      } catch { /* ignore unparseable flight fragment */ }
    }
  }
  return parsedAny ? records : undefined;
}

function collectCombinedNextFlightData(htmlString: string): Record<string, unknown> | undefined {
  if (!htmlString.includes("__next_f")) return undefined;
  const parts: string[] = [];
  NEXT_FLIGHT_PUSH_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = NEXT_FLIGHT_PUSH_RE.exec(htmlString)) !== null) {
    const lit = extractBalancedJsonLiteral(htmlString, m.index + m[0].length);
    if (!lit) continue;
    NEXT_FLIGHT_PUSH_RE.lastIndex = lit.endIdx;
    try {
      const arr: unknown = JSON.parse(lit.literal);
      if (Array.isArray(arr) && arr.length >= 2 && typeof arr[1] === "string") {
        parts.push(arr[1]);
      }
    } catch { /* ignore malformed chunk */ }
  }
  if (parts.length < 2) return undefined;
  return parseCombinedNextFlightStream(parts.join(""));
}

function isScalarCell(value: unknown): value is string | number | boolean | null {
  return value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

function flattenSimpleCell(value: unknown): string | number | boolean | null | undefined {
  if (isScalarCell(value)) return value;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    for (const k of ["name", "title", "label", "value", "id"]) {
      if (typeof obj[k] === "string" || typeof obj[k] === "number") return obj[k] as string | number;
    }
  }
  return undefined;
}

function tryBuildDatasetFromArray(
  arr: readonly unknown[],
  source: SsrExtractedDataset["source"],
  path: string,
): { dataset: SsrExtractedDataset; score: number } | undefined {
  if (arr.length < 3 || arr.length > 5_000) return undefined;
  const objRows: Array<Record<string, unknown>> = [];
  for (const item of arr) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    objRows.push(item as Record<string, unknown>);
  }
  if (objRows.length < 3 || objRows.length < Math.ceil(arr.length * 0.7)) return undefined;

  const keyPresence = new Map<string, number>();
  const keyDistinct = new Map<string, Set<string>>();
  const keyOrder: string[] = [];
  const sampleSize = Math.min(objRows.length, 60);
  for (let i = 0; i < sampleSize; i++) {
    const row = objRows[i]!;
    for (const [k, rawVal] of Object.entries(row)) {
      if (!k || k.startsWith("$") || SSR_NOISE_KEY_SET.has(k)) continue;
      const flat = flattenSimpleCell(rawVal);
      if (flat === undefined) continue;
      if (!keyPresence.has(k)) keyOrder.push(k);
      keyPresence.set(k, (keyPresence.get(k) ?? 0) + 1);
      let dset = keyDistinct.get(k);
      if (!dset) { dset = new Set(); keyDistinct.set(k, dset); }
      if (dset.size < 10 && flat !== null && String(flat).trim() !== "") {
        dset.add(String(flat).slice(0, 60));
      }
    }
  }

  const minPresence = Math.max(3, Math.ceil(sampleSize * 0.6));
  const columns = keyOrder.filter(k => (keyPresence.get(k) ?? 0) >= minPresence);
  if (columns.length < 2) return undefined;
  const allLinkOnly = columns.every(k => ["rel", "href", "src", "type", "media", "as", "sizes", "crossOrigin"].includes(k));
  if (allLinkOnly) return undefined;
  const hasDiverseColumn = columns.some(k => (keyDistinct.get(k)?.size ?? 0) >= 2);
  if (!hasDiverseColumn) return undefined;

  const selectedCols = columns.slice(0, 14);
  const rows: Array<Record<string, string | number | boolean | null>> = [];
  for (const row of objRows) {
    const outRow: Record<string, string | number | boolean | null> = {};
    let nonNull = 0;
    for (const col of selectedCols) {
      const flat = flattenSimpleCell(row[col]);
      if (flat !== undefined) {
        outRow[col] = flat;
        if (flat !== null && String(flat).trim() !== "") nonNull++;
      } else {
        outRow[col] = null;
      }
    }
    if (nonNull >= 2) rows.push(outRow);
  }
  if (rows.length < 3) return undefined;

  const valuableColHits = selectedCols.filter(
    c => SSR_VALUABLE_COL_RE.test(c) || /(?:score|rate|rank|model|pass|price|cost|version|latency|metric|accuracy|elo)/i.test(c),
  ).length;
  const hasNumericCol = selectedCols.some(c => rows.slice(0, 10).some(r => typeof r[c] === "number"));
  if (selectedCols.length < 3 && valuableColHits === 0 && !hasNumericCol) return undefined;

  const score = Math.min(rows.length, 200) * 2 + selectedCols.length * 10 + valuableColHits * 35 + (hasNumericCol ? 20 : 0);
  return {
    dataset: {
      source,
      path,
      columns: selectedCols,
      rows,
      totalRows: rows.length,
    },
    score,
  };
}

export function extractSsrHydrationDatasets(htmlString: string): SsrExtractedDataset[] {
  if (
    !htmlString
    || !/__NEXT_DATA__|__next_f|__NUXT__|application\/ld\+json|application\/json|__INITIAL_STATE__|__PRELOADED_STATE__|__SVELTEKIT_DATA__/i.test(htmlString)
  ) {
    return [];
  }
  const $ = createHtmlQueryHandle(htmlString);
  const hydration = $.hydration();
  const jsonLd = $.jsonLd();
  const combinedFlight = collectCombinedNextFlightData(htmlString);

  const found: Array<{ dataset: SsrExtractedDataset; score: number }> = [];
  const visited = new WeakSet<object>();
  let steps = 0;
  const MAX_STEPS = 20_000;

  const walk = (node: unknown, source: SsrExtractedDataset["source"], path: string, depth: number): void => {
    if (steps++ > MAX_STEPS || depth > 16 || !node || typeof node !== "object") return;
    if (visited.has(node)) return;
    visited.add(node);
    if (Array.isArray(node)) {
      const cand = tryBuildDatasetFromArray(node, source, path);
      if (cand) {
        found.push(cand);
        return;
      }
      const maxScan = Math.min(node.length, 120);
      for (let i = 0; i < maxScan; i++) {
        walk(node[i], source, `${path}[${i}]`, depth + 1);
      }
      return;
    }
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (v && typeof v === "object") {
        walk(v, source, path ? `${path}.${k}` : k, depth + 1);
      }
    }
  };

  for (let i = 0; i < hydration.length; i++) {
    const blk = hydration[i]!;
    const label = blk.id ?? `${blk.kind}[${i}]`;
    walk(blk.data, blk.kind, label, 0);
  }
  if (combinedFlight) {
    walk(combinedFlight, "next_flight", "flight_stream", 0);
  }
  for (let i = 0; i < jsonLd.length; i++) {
    walk(jsonLd[i], "json_ld", `jsonLd[${i}]`, 0);
  }

  found.sort((a, b) => b.score - a.score || b.dataset.totalRows - a.dataset.totalRows);
  const deduped: SsrExtractedDataset[] = [];
  const seenSig = new Set<string>();
  for (const entry of found) {
    const ds = entry.dataset;
    const firstRowSig = JSON.stringify(ds.rows[0] ?? {});
    const sig = `${ds.totalRows}|${ds.columns.join(",")}|${firstRowSig.slice(0, 120)}`;
    if (seenSig.has(sig)) continue;
    seenSig.add(sig);
    deduped.push(ds);
    if (deduped.length >= 3) break;
  }
  return deduped;
}

export function bodyLacksSsrDatasetRows(body: string, datasets: readonly SsrExtractedDataset[]): boolean {
  const top = datasets[0];
  if (!top || top.rows.length < 3) return false;
  const hay = body.toLowerCase();
  // If the SSR dataset pairs string labels with non-trivial numeric metrics
  // (e.g. a leaderboard whose model names only appeared in `<option>` filter
  // dropdowns while scores are missing from Markdown), require both label and
  // at least one formatted metric value to appear in `body`.
  const metricCols = top.columns.filter(c =>
    !/^(?:id|rank|index|idx|order|pos|position)$/i.test(c)
    && top.rows.slice(0, 5).some(row => typeof row[c] === "number" && Number.isFinite(row[c] as number) && Math.abs(row[c] as number) > 0),
  );
  if (metricCols.length > 0) {
    const sampleRows = top.rows.slice(0, 5);
    let pairedHits = 0;
    for (const row of sampleRows) {
      const label = top.columns
        .map(c => row[c])
        .find(v => typeof v === "string" && v.trim().length >= 3 && !/^https?:\/\//i.test(v.trim()));
      const labelFound = typeof label !== "string" || hay.includes(label.trim().toLowerCase());
      if (!labelFound) continue;
      const metricFound = metricCols.some(c => {
        const n = row[c];
        if (typeof n !== "number" || !Number.isFinite(n)) return false;
        const forms = new Set([String(n), n.toFixed(1), n.toFixed(2)]);
        return [...forms].some(f => f.length >= 2 && hay.includes(f));
      });
      if (metricFound) pairedHits++;
    }
    if (pairedHits < Math.min(2, sampleRows.length)) return true;
  }
  const probes: string[] = [];
  for (const row of top.rows.slice(0, 5)) {
    const bestVal = top.columns
      .map(c => row[c])
      .find(v => typeof v === "string" && v.trim().length >= 3 && !/^https?:\/\//i.test(v.trim()));
    if (typeof bestVal === "string") probes.push(bestVal.trim().toLowerCase());
  }
  if (probes.length === 0) {
    for (const row of top.rows.slice(0, 5)) {
      const numVal = top.columns.map(c => row[c]).find(v => typeof v === "number");
      if (typeof numVal === "number") probes.push(String(numVal));
    }
  }
  if (probes.length === 0) return false;
  let hits = 0;
  for (const p of probes) {
    if (hay.includes(p)) hits++;
  }
  return hits < Math.min(2, probes.length);
}

function escapeMdCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  const s = String(value).replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
  return s.length > 80 ? `${s.slice(0, 77)}...` : s;
}

export function formatSsrDatasetsMarkdown(
  datasets: readonly SsrExtractedDataset[],
  opts: { dataSidecarPath?: string; maxRows?: number } = {},
): string {
  if (datasets.length === 0) return "";
  const maxRows = opts.maxRows ?? 40;
  const parts: string[] = ["## Extracted SSR Data (from page hydration payload)"];
  if (opts.dataSidecarPath) {
    parts.push(`Lossless JSON sidecar: \`${opts.dataSidecarPath}\``);
  }
  for (const ds of datasets) {
    const shownRows = ds.rows.slice(0, maxRows);
    parts.push(
      "",
      `### Dataset: \`${ds.path}\` (${ds.source} · ${ds.totalRows} rows · columns: ${ds.columns.join(", ")})`,
      "",
      `| ${ds.columns.map(escapeMdCell).join(" | ")} |`,
      `| ${ds.columns.map(() => "---").join(" | ")} |`,
      ...shownRows.map(row => `| ${ds.columns.map(c => escapeMdCell(row[c])).join(" | ")} |`),
    );
    if (ds.totalRows > shownRows.length) {
      parts.push(`_(Showing top ${shownRows.length} of ${ds.totalRows} rows — full dataset in sidecar JSON)_`);
    }
  }
  return parts.join("\n");
}
