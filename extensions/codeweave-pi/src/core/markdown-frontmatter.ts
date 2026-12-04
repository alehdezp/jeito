import { createHash } from "node:crypto";
import { closeSync, openSync, readSync } from "node:fs";
import { isMap, isScalar, isSeq, parseDocument } from "yaml";
import { basename } from "node:path";

/** Only a README's leading YAML may be hidden; other HTML comments are body text. */
function frontmatterOpeningLine(lines: string[], path: string): number {
  return basename(path).toLowerCase() === "readme.md" && lines[0]?.trim() === "<!--" && lines[1]?.trim() === "---" ? 1 : 0;
}

export interface MarkdownLineInterval {
  start: number;
  end: number;
}

export const MARKDOWN_FRONTMATTER_TOKEN_BUDGET = 300;
export const MARKDOWN_FRONTMATTER_BUDGET = MARKDOWN_FRONTMATTER_TOKEN_BUDGET * 4;
export const MARKDOWN_GOVERNANCE_SUMMARY_MAX_CHARS = 600;

export type MarkdownFrontmatterStatus = "full" | "summary" | "absent" | "already_seen" | "deferred" | "omitted";

export interface MarkdownFrontmatterRelationship {
  field: "code" | "related";
  value: string;
}

export interface MarkdownFrontmatterReference extends MarkdownFrontmatterRelationship {
  interval: MarkdownLineInterval;
  /** Zero-based, end-exclusive UTF-16 offsets in lines.join("\n"), including YAML quotes. */
  startOffset: number;
  endOffset: number;
}

export interface MarkdownFrontmatterSelection {
  status: MarkdownFrontmatterStatus;
  intervals: MarkdownLineInterval[];
  text: string;
  inspected: boolean;
  relationships: MarkdownFrontmatterRelationship[];
  relationshipEvidence?: string;
  governanceNote?: string;
  digest?: string;
}

interface ParsedMarkdownRelationship extends MarkdownFrontmatterRelationship {
  interval: MarkdownLineInterval;
  site: Omit<MarkdownFrontmatterReference, "field" | "value">;
}

export interface OperationalFrontmatterData {
  title?: string;
  description?: string;
  purpose?: string;
  owns?: string;
  status?: string;
  when_to_read?: unknown;
  use_when?: unknown;
  lens?: unknown;
  read?: string;
  not_for?: unknown;
  belongs_elsewhere?: unknown;
  changes?: unknown;
  changing_this_file?: unknown;
  honest_state?: unknown;
  hasOperationalValue: boolean;
  hasRichGovernance: boolean;
}

interface MarkdownFrontmatter {
  full: MarkdownLineInterval;
  title?: MarkdownLineInterval;
  description?: MarkdownLineInterval;
  relationships: ParsedMarkdownRelationship[];
  operational: OperationalFrontmatterData;
}
export interface MarkdownFrontmatterExposureState {
  seenPaths: Set<string>;
  digestByPath: Map<string, string>;
}

export function createMarkdownFrontmatterExposureState(): MarkdownFrontmatterExposureState {
  return { seenPaths: new Set(), digestByPath: new Map() };
}

export function commitMarkdownFrontmatterExposure(state: MarkdownFrontmatterExposureState, canonicalPath: string, digest?: string): void {
  if (!state) return;
  if (!state.seenPaths) state.seenPaths = new Set();
  if (!state.digestByPath) state.digestByPath = new Map();
  state.seenPaths.add(canonicalPath);
  if (digest) state.digestByPath.set(canonicalPath, digest);
}

export function cloneMarkdownFrontmatterExposureState(state: MarkdownFrontmatterExposureState): MarkdownFrontmatterExposureState {
  return {
    seenPaths: new Set(state?.seenPaths ?? []),
    digestByPath: new Map(state?.digestByPath ?? []),
  };
}

export function selectMarkdownFrontmatter(params: {
  path: string;
  lines: string[];
  canonicalPath: string;
  exposureState: MarkdownFrontmatterExposureState;
  maxBytes: number;
  visibleIntervals?: MarkdownLineInterval[];
  selectedHeading?: string;
  raw?: boolean;
}): MarkdownFrontmatterSelection {
  if (!/\.mdx?$/i.test(params.path)) return empty("absent", false);
  const digest = markdownFrontmatterDigest(params.lines, params.path);
  if (markdownFrontmatterExposureSeen(params.exposureState, params.canonicalPath, digest)) return empty("already_seen", false, [], digest);

  const frontmatter = parseMarkdownFrontmatter(params.lines, params.path);
  if (!frontmatter) return empty("absent", true, [], digest);
  if (params.raw || intervalCovered(frontmatter.full, params.visibleIntervals ?? [])) {
    return empty("already_seen", true, visibleRelationships(frontmatter.relationships, [frontmatter.full]), digest);
  }

  // Suppress noise-only frontmatter (e.g. only tags/created/updated/author/audience).
  if (!frontmatter.operational.hasOperationalValue && frontmatter.relationships.length === 0) {
    return empty("omitted", true, [], digest);
  }

  const isPartialSlice = Array.isArray(params.visibleIntervals) && params.visibleIntervals.length > 0
    && !intervalCovered({ start: 1, end: params.lines.length }, params.visibleIntervals);
  const isReadWhole = typeof frontmatter.operational.read === "string"
    && frontmatter.operational.read.trim().toLowerCase() === "whole";
  const readWholeNote = isReadWhole && isPartialSlice
    ? "[frontmatter] read: whole — this document asks to be read whole before editing or deciding."
    : undefined;

  const full = renderIntervals(params.lines, [frontmatter.full]);
  if (byteLength(full) <= params.maxBytes) {
    return selected("full", [frontmatter.full], full, frontmatter.relationships, digest, readWholeNote);
  }

  if (frontmatter.operational.hasRichGovernance) {
    const synthesized = synthesizeOperationalFrontmatter(frontmatter.operational, {
      isPartialSlice,
      selectedHeading: params.selectedHeading,
      maxChars: MARKDOWN_GOVERNANCE_SUMMARY_MAX_CHARS,
    });
    if (synthesized) {
      return selected("summary", [], synthesized, frontmatter.relationships, digest);
    }
  }

  const summaryIntervals = [frontmatter.title, frontmatter.description].filter((value): value is MarkdownLineInterval => Boolean(value));
  const summary = renderIntervals(params.lines, summaryIntervals);
  if (summary) return selected("summary", summaryIntervals, summary, frontmatter.relationships, digest, readWholeNote);

  return empty("omitted", true, [], digest);
}
function markdownFrontmatterExposureSeen(state: MarkdownFrontmatterExposureState, canonicalPath: string, digest: string): boolean {
  if (!state?.seenPaths?.has(canonicalPath)) return false;
  const previous = state.digestByPath?.get(canonicalPath);
  return previous === undefined || previous === digest;
}

function markdownFrontmatterDigest(lines: string[], path: string): string {
  const opening = frontmatterOpeningLine(lines, path);
  let end = 0;
  if (lines[opening]?.trim() === "---") {
    const closingIndex = lines.slice(opening + 1).findIndex(line => line.trim() === "---");
    end = closingIndex < 0 ? lines.length : closingIndex + opening + 2;
    if (opening && lines[end]?.trim() === "-->") end++;
  }
  const source = end ? lines.slice(0, end).join("\n") : "<no-leading-frontmatter>";
  return createHash("sha256").update(source).digest("hex");
}

/** Association evidence is independent of frontmatter display budgets and exposure history. */
export function extractMarkdownFrontmatterRelationships(lines: string[], path = ""): MarkdownFrontmatterReference[] {
  return (parseMarkdownFrontmatter(lines, path)?.relationships ?? []).map(({ field, value, site }) => ({ field, value, ...site }));
}

const NOISE_ONLY_KEYS = new Set(["tags", "created", "updated", "author", "audience"]);

function scalarText(value: unknown): string | undefined {
  if (typeof value === "string") {
    const cleaned = value.replace(/\s+/g, " ").trim();
    return cleaned || undefined;
  }
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
}

function nonEmptyValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.some(nonEmptyValue);
  if (typeof value === "object") return Object.values(value as Record<string, unknown>).some(nonEmptyValue);
  return true;
}

function extractOperationalData(rawObj: unknown, hasRelationships: boolean): OperationalFrontmatterData {
  const record = rawObj && typeof rawObj === "object" && !Array.isArray(rawObj)
    ? rawObj as Record<string, unknown>
    : {};
  const title = scalarText(record.title);
  const description = scalarText(record.description);
  const purpose = scalarText(record.purpose);
  const owns = scalarText(record.owns);
  const status = scalarText(record.status);
  const read = scalarText(record.read);
  const when_to_read = nonEmptyValue(record.when_to_read) ? record.when_to_read : undefined;
  const use_when = nonEmptyValue(record.use_when) ? record.use_when : undefined;
  const lens = nonEmptyValue(record.lens) ? record.lens : undefined;
  const not_for = nonEmptyValue(record.not_for) ? record.not_for : undefined;
  const belongs_elsewhere = nonEmptyValue(record.belongs_elsewhere) ? record.belongs_elsewhere : undefined;
  const changes = nonEmptyValue(record.changes) ? record.changes : undefined;
  const changing_this_file = nonEmptyValue(record.changing_this_file) ? record.changing_this_file : undefined;
  const honest_state = nonEmptyValue(record.honest_state) ? record.honest_state : undefined;

  const nonActiveStatus = Boolean(status && status.toLowerCase() !== "active");
  const isReadWhole = Boolean(read && read.toLowerCase() === "whole");
  const hasRichGovernance = Boolean(
    purpose
    || owns
    || nonActiveStatus
    || when_to_read !== undefined
    || use_when !== undefined
    || lens !== undefined
    || isReadWhole
    || not_for !== undefined
    || belongs_elsewhere !== undefined
    || changes !== undefined
    || changing_this_file !== undefined
    || honest_state !== undefined,
  );
  const hasOperationalValue = Boolean(
    hasRichGovernance
    || title
    || description
    || hasRelationships
    || Object.keys(record).some(k => !NOISE_ONLY_KEYS.has(k) && k !== "status" && nonEmptyValue(record[k])),
  );
  return {
    title,
    description,
    purpose,
    owns,
    status,
    when_to_read,
    use_when,
    lens,
    read,
    not_for,
    belongs_elsewhere,
    changes,
    changing_this_file,
    honest_state,
    hasOperationalValue,
    hasRichGovernance,
  };
}

function parseMarkdownFrontmatter(lines: string[], path: string): MarkdownFrontmatter | undefined {
  const opening = frontmatterOpeningLine(lines, path);
  if (lines[opening]?.trim() !== "---") return undefined;
  const closingIndex = lines.slice(opening + 1).findIndex(line => line.trim() === "---");
  if (closingIndex < 0) return undefined;
  const closingLineIndex = closingIndex + opening + 1;
  if (opening && lines[closingLineIndex + 1]?.trim() !== "-->") return undefined;
  const body = lines.slice(opening + 1, closingLineIndex).join("\n");
  if (opening && body.includes("-->")) return undefined;
  const document = parseDocument(body);
  if (document.errors.length || !isMap(document.contents)) return undefined;

  const relationships: ParsedMarkdownRelationship[] = [];
  let titleInterval: MarkdownLineInterval | undefined;
  let descriptionInterval: MarkdownLineInterval | undefined;
  for (const pair of document.contents.items) {
    const key = isScalar(pair.key) ? String(pair.key.value ?? "") : "";
    if (!pair.key?.range || !pair.value?.range) continue;
    const interval = {
      start: sourceLine(body, pair.key.range[0], opening),
      end: sourceLine(body, Math.max(pair.value.range[0], pair.value.range[1] - 1), opening),
    };
    if (key === "title" || key === "description") {
      if (!isScalar(pair.value) || typeof pair.value.value !== "string") continue;
      if (key === "title") titleInterval = interval;
      else descriptionInterval = interval;
      continue;
    }
    if (key !== "code" && key !== "related") continue;
    const values = isSeq(pair.value) ? pair.value.items : [pair.value];
    for (const item of values) {
      if (!isScalar(item) || typeof item.value !== "string") continue;
      const range = item.range ?? pair.value.range;
      const bodyOffset = lines.slice(0, opening + 1).reduce((sum, line) => sum + line.length + 1, 0);
      relationships.push({ field: key, value: item.value, interval, site: {
        interval: { start: sourceLine(body, range[0], opening), end: sourceLine(body, Math.max(range[0], range[1] - 1), opening) },
        startOffset: bodyOffset + range[0], endOffset: bodyOffset + range[1],
      } });
    }
  }
  let jsValue: unknown;
  try { jsValue = document.toJS(); } catch { jsValue = {}; }
  return {
    full: { start: 1, end: closingLineIndex + 1 + opening },
    ...(titleInterval ? { title: titleInterval } : {}),
    ...(descriptionInterval ? { description: descriptionInterval } : {}),
    relationships,
    operational: extractOperationalData(jsValue, relationships.length > 0),
  };
}

function compactListItems(value: unknown, maxItems: number, maxItemChars = 90): string[] {
  const out: string[] = [];
  const push = (raw: string) => {
    const cleaned = raw.replace(/\s+/g, " ").trim();
    if (!cleaned || out.length >= maxItems) return;
    out.push(cleaned.length > maxItemChars ? `${cleaned.slice(0, maxItemChars - 1)}…` : cleaned);
  };
  if (typeof value === "string") {
    push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) {
      if (out.length >= maxItems) break;
      if (typeof item === "string") push(item);
      else if (item && typeof item === "object") {
        const entries = Object.entries(item as Record<string, unknown>);
        if (entries.length === 1) push(`${entries[0]![0]} -> ${scalarText(entries[0]![1]) ?? ""}`);
        else push(entries.map(([k, v]) => `${k}: ${scalarText(v) ?? ""}`).join(", "));
      }
    }
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (out.length >= maxItems) break;
      const val = scalarText(v) ?? (Array.isArray(v) ? v.map(x => scalarText(x)).filter(Boolean).join(", ") : "");
      push(val ? `${k} -> ${val}` : k);
    }
  }
  return out;
}

function formatHonestState(honestState: unknown, selectedHeading?: string): string | undefined {
  if (!honestState) return undefined;
  const headingTokens = (selectedHeading ?? "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(t => t.length >= 3);
  const matchesHeading = (text: string): boolean =>
    headingTokens.length > 0 && headingTokens.some(t => text.toLowerCase().includes(t));

  if (typeof honestState === "string") {
    return `honest_state: ${honestState.replace(/\s+/g, " ").trim().slice(0, 120)}`;
  }
  if (typeof honestState !== "object" || Array.isArray(honestState)) return undefined;
  const rec = honestState as Record<string, unknown>;
  const buckets: Array<{ label: string; items: string[] }> = [];
  for (const key of ["in_progress", "untested"] as const) {
    const rawItems = compactListItems(rec[key], 8, 80);
    if (!rawItems.length) continue;
    rawItems.sort((a, b) => (matchesHeading(b) ? 1 : 0) - (matchesHeading(a) ? 1 : 0));
    buckets.push({ label: key, items: rawItems.slice(0, 3) });
  }
  if (!buckets.length && rec.settled) {
    const settled = compactListItems(rec.settled, 2, 70);
    if (settled.length) buckets.push({ label: "settled", items: settled });
  }
  if (!buckets.length) return undefined;
  return `honest_state: ${buckets.map(b => `${b.label}=[${b.items.join("; ")}]`).join("; ")}`;
}

export function synthesizeOperationalFrontmatter(
  ops: OperationalFrontmatterData,
  options: { isPartialSlice?: boolean; selectedHeading?: string; maxChars?: number } = {},
): string {
  const maxChars = Math.max(120, options.maxChars ?? MARKDOWN_GOVERNANCE_SUMMARY_MAX_CHARS);
  const parts: string[] = [];

  const lead = ops.purpose ?? ops.owns ?? ops.description ?? ops.title;
  if (lead) {
    const label = ops.purpose ? "purpose" : ops.owns ? "owns" : ops.description ? "description" : "title";
    parts.push(`${label}: ${lead.slice(0, 180)}`);
  }
  if (ops.owns && ops.purpose && ops.owns !== ops.purpose) {
    parts.push(`owns: ${ops.owns.slice(0, 120)}`);
  }
  if (ops.status && ops.status.toLowerCase() !== "active") {
    parts.push(`status: ${ops.status}`);
  }
  if (ops.read && ops.read.toLowerCase() === "whole") {
    parts.push(options.isPartialSlice
      ? "read: whole (WARNING: partial slice read — read whole doc)"
      : "read: whole");
  }
  const routes = [
    ...compactListItems(ops.belongs_elsewhere, 3, 85),
    ...compactListItems(ops.not_for, 3, 85),
  ].slice(0, 3);
  if (routes.length) {
    const routeLabel = ops.belongs_elsewhere ? "belongs_elsewhere" : "not_for";
    parts.push(`${routeLabel}: ${routes.join("; ")}`);
  }
  if (ops.changing_this_file && typeof ops.changing_this_file === "object" && !Array.isArray(ops.changing_this_file)) {
    const ctf = ops.changing_this_file as Record<string, unknown>;
    const needsOwner = compactListItems(ctf.needs_owner, 3, 80);
    if (needsOwner.length) parts.push(`needs_owner: ${needsOwner.join("; ")}`);
    else {
      const safe = compactListItems(ctf.safe, 2, 70);
      if (safe.length) parts.push(`changing_this_file.safe: ${safe.join("; ")}`);
    }
  } else if (ops.changes) {
    const changeItems = compactListItems(ops.changes, 2, 85);
    if (changeItems.length) parts.push(`changes: ${changeItems.join("; ")}`);
  }
  const honest = formatHonestState(ops.honest_state, options.selectedHeading);
  if (honest) parts.push(honest);

  const triggerSource = ops.use_when ?? ops.when_to_read ?? ops.lens;
  if (triggerSource) {
    const triggerLabel = ops.use_when ? "use_when" : ops.when_to_read ? "when_to_read" : "lens";
    const triggerItems = compactListItems(triggerSource, 2, 75);
    if (triggerItems.length) parts.push(`${triggerLabel}: ${triggerItems.join("; ")}`);
  }

  if (parts.length === 0) return "";
  const prefix = "[frontmatter summary] ";
  let out = prefix;
  for (const part of parts) {
    const sep = out === prefix ? "" : " | ";
    if (out.length + sep.length + part.length <= maxChars) {
      out += sep + part;
    } else if (out === prefix) {
      out += `${part.slice(0, Math.max(16, maxChars - prefix.length - 1))}…`;
      break;
    } else {
      const rem = maxChars - out.length - sep.length;
      if (rem >= 28) {
        out += `${sep}${part.slice(0, rem - 1)}…`;
      }
      break;
    }
  }
  return out;
}

/** Fast 4KB head probe for `ls` room-level Markdown previews. Returns a concise <=maxChars preview ONLY when operational keys (`purpose`, `owns`, non-active `status`, or `read: whole`) are present. */
export function extractMarkdownOperationalPreview(filePath: string, maxChars = 80): string | undefined {
  let sample = "";
  let fd = -1;
  try {
    const buf = Buffer.allocUnsafe(4096);
    fd = openSync(filePath, "r");
    const n = readSync(fd, buf, 0, buf.length, 0);
    sample = buf.toString("utf8", 0, n);
  } catch {
    return undefined;
  } finally {
    if (fd >= 0) {
      try { closeSync(fd); } catch {}
    }
  }
  if (sample.startsWith("\uFEFF")) sample = sample.slice(1);
  if (!sample.startsWith("---") && !sample.startsWith("<!--")) return undefined;
  const lines = sample.replace(/\r\n?/g, "\n").split("\n");
  const parsed = parseMarkdownFrontmatter(lines, filePath);
  if (!parsed) return undefined;
  const ops = parsed.operational;
  const badges: string[] = [];
  if (ops.status && ops.status.toLowerCase() !== "active") badges.push(`[${ops.status}]`);
  if (ops.read && ops.read.toLowerCase() === "whole") badges.push("[read: whole]");
  const summary = ops.purpose ?? ops.owns;
  if (!summary && badges.length === 0) return undefined;
  const combined = [badges.join(" "), summary ?? ""].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
  if (!combined) return undefined;
  return combined.length > maxChars ? `${combined.slice(0, maxChars - 1)}…` : combined;
}

function sourceLine(body: string, offset: number, opening: number): number {
  let line = opening + 2;
  for (let index = 0; index < Math.min(offset, body.length); index++) if (body.charCodeAt(index) === 10) line++;
  return line;
}

function intervalCovered(target: MarkdownLineInterval, intervals: MarkdownLineInterval[]): boolean {
  return intervals.some(interval => interval.start <= target.start && interval.end >= target.end);
}

function renderIntervals(lines: string[], intervals: MarkdownLineInterval[]): string {
  const merged: MarkdownLineInterval[] = [];
  for (const interval of [...intervals].sort((a, b) => a.start - b.start)) {
    const previous = merged.at(-1);
    if (previous && interval.start <= previous.end + 1) previous.end = Math.max(previous.end, interval.end);
    else merged.push({ ...interval });
  }
  return merged.map(interval => lines.slice(interval.start - 1, interval.end).map((line, index) => `${interval.start + index}:${line}`).join("\n")).join("\n…\n");
}

function visibleRelationships(relationships: ParsedMarkdownRelationship[], intervals: MarkdownLineInterval[]): MarkdownFrontmatterRelationship[] {
  return relationships.filter(relationship => intervalCovered(relationship.interval, intervals)).map(({ field, value }) => ({ field, value }));
}

function selected(status: "full" | "summary", intervals: MarkdownLineInterval[], text: string, relationships: ParsedMarkdownRelationship[], digest: string, governanceNote?: string): MarkdownFrontmatterSelection {
  return { status, intervals, text, inspected: true, relationships: visibleRelationships(relationships, intervals), ...(governanceNote ? { governanceNote } : {}), digest };
}

function empty(status: MarkdownFrontmatterStatus, inspected: boolean, relationships: MarkdownFrontmatterRelationship[] = [], digest?: string): MarkdownFrontmatterSelection {
  return { status, intervals: [], text: "", inspected, relationships, digest };
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}
