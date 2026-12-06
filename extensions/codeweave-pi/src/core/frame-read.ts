import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { detectPrimaryDataCollection, parseDataSelector, parseJsonOrJsonl, projectDataSlice } from "./gcformat.ts";
import { redactText } from "./redaction.ts";
import { parseLineRanges } from "./source-selector.ts";
import { normalizeToLF, splitLogicalLines, stripBom } from "./text-normalize.ts";

const FRAME_PREFIX_RE = /^@?(?:parent:)?(?:sa:|ev_|frame:|web:|sh:)/i;
const MAX_FRAME_READ_BYTES = 4 * 1024 * 1024;
const MAX_FRAME_TEXT_OUTPUT_BYTES = 40 * 1024;
const MAX_ANCESTOR_DEPTH = 4;

export interface ParsedFrameUri {
  rawInput: string;
  explicitParent: boolean;
  /** Canonical/lookup handle (e.g. `sa:scout`, `sa:scout#1`, `ev_a1b2`, `web:1`, `sh:2`, `tool:5`). */
  handle: string;
  /** Display handle preserving user-facing prefix (e.g. `sa:scout`, `ev_a1b2`, `parent:sa:scout`). */
  displayHandle: string;
  /** Optional line range selector (e.g. `20..65`, `1..10,30..40`). */
  lineSelector?: string;
  /** Optional double-colon selector (Markdown section `part-2#2`, JSON `rows[status=error]{id,msg}`, or `?term`). */
  doubleColonSelector?: string;
  /** Optional inline grep pattern extracted from `?/pattern/flags`. */
  inlineGrep?: string;
  raw: boolean;
  full: boolean;
}

export interface ResolvedFrameReadResult {
  kind: "handled" | "not_found" | "error";
  text: string;
  rawText?: string;
  displayPath: string;
  canonicalId?: string;
  format?: string;
  lineCount?: number;
  complete?: boolean;
  summarized?: boolean;
  refused?: boolean;
  error?: string;
  details?: Record<string, unknown>;
}

function defaultFramesStateHome(): string {
  const envOverride = process.env.JEITO_NAVIGATION_HOME?.trim() || process.env.PI_NAV_STATE_HOME?.trim();
  if (envOverride) return envOverride;
  return join(homedir(), ".pi", "navigation");
}

function sanitizeSessionKey(raw: string): string {
  return String(raw || "").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
}

function hashPointerKey(input: string): string {
  return createHash("sha256").update(input).digest("hex").slice(0, 16);
}

export function looksLikeFrameUri(rawPath: string): boolean {
  const trimmed = String(rawPath ?? "").trim();
  return FRAME_PREFIX_RE.test(trimmed);
}

/**
 * Parse a frame URI such as:
 * - `sa:scout`
 * - `sa:scout:20..65`
 * - `sa:scout::part-2#2`
 * - `sa:scout?/Blocker/`
 * - `ev_a1b2::rows[status=error]{id,msg}`
 * - `frame:tool:5:1..40`
 * - `parent:sa:scout#1:10..30`
 */
export function parseFrameUri(rawInput: string): ParsedFrameUri | undefined {
  let work = String(rawInput ?? "").trim();
  if (!looksLikeFrameUri(work)) return undefined;
  if (work.startsWith("@")) work = work.slice(1);

  let inlineGrep: string | undefined;
  const inlineGrepMatch = /^(.+?)\?\/(.+)\/([ims]*)$/.exec(work);
  if (inlineGrepMatch?.[1] && inlineGrepMatch[2]) {
    const flags = inlineGrepMatch[3] ?? "";
    inlineGrep = flags ? `/${inlineGrepMatch[2]}/${flags}` : inlineGrepMatch[2];
    work = inlineGrepMatch[1].trim();
  }

  let raw = false;
  if (work.toLowerCase().endsWith("::raw")) {
    raw = true;
    work = work.slice(0, -5);
  } else if (work.toLowerCase().endsWith(":raw")) {
    raw = true;
    work = work.slice(0, -4);
  }

  let full = false;
  if (!raw && work.toLowerCase().endsWith(":full") && !work.toLowerCase().endsWith("::full")) {
    full = true;
    work = work.slice(0, -5);
  }

  let explicitParent = false;
  if (/^parent:/i.test(work)) {
    explicitParent = true;
    work = work.slice("parent:".length);
  }
  const unwrappedFramePrefix = /^frame:/i.test(work);
  if (unwrappedFramePrefix) {
    work = work.slice("frame:".length);
    if (/^parent:/i.test(work)) {
      explicitParent = true;
      work = work.slice("parent:".length);
    }
  }

  // Split off `::...` selector first (Markdown section or JSON selector).
  let doubleColonSelector: string | undefined;
  const dcIdx = work.indexOf("::");
  if (dcIdx > 0) {
    doubleColonSelector = work.slice(dcIdx + 2).trim();
    work = work.slice(0, dcIdx);
  }

  // Match canonical frame handle at the start of `work`.
  const handlePatterns = [
    /^(sa:(?:last|[A-Za-z0-9_-]{1,64}(?:#\d+)?))(.*)$/i,
    /^(ev_[A-Za-z0-9_-]{2,64})(.*)$/,
    /^(web:(?:last|\d+))(.*)$/i,
    /^(sh:(?:last|[A-Za-z0-9._-]{1,64}))(.*)$/i,
    ...(unwrappedFramePrefix
      ? [
          /^(tool:\d+)(.*)$/i,
          /^(cm:(?:last|[A-Za-z0-9._-]{1,64}))(.*)$/i,
          /^(prompt:(?:last|\d+))(.*)$/i,
          /^(draft:(?:last|[A-Za-z0-9._-]{1,64}))(.*)$/i,
          /^(probe:[A-Za-z0-9._-]{1,64})(.*)$/i,
          /^(last:[A-Za-z0-9_-]{1,64})(.*)$/i,
          /^([A-Za-z0-9_.-]{2,64})(.*)$/,
        ]
      : []),
  ];

  let handle = "";
  let tail = "";
  for (const re of handlePatterns) {
    const m = re.exec(work);
    if (m?.[1]) {
      handle = m[1];
      tail = m[2] ?? "";
      break;
    }
  }
  if (!handle) return undefined;
  if (handle.includes("..") || handle.includes("/") || handle.includes("\\")) return undefined;

  // Normalize handle prefix casing for lookup consistency (keep ev_ case-sensitive)
  if (!handle.startsWith("ev_")) {
    const colon = handle.indexOf(":");
    if (colon > 0) {
      handle = `${handle.slice(0, colon).toLowerCase()}:${handle.slice(colon + 1)}`;
    }
  }

  let lineSelector: string | undefined;
  if (tail) {
    if (tail.startsWith(":")) {
      const candidate = tail.slice(1).trim();
      if (/^(?:-\d+|L?\d+(?:(?:\.\.|[-+])L?\d*)?)(?:,(?:-\d+|L?\d+(?:(?:\.\.|[-+])L?\d*)?))*$/i.test(candidate)) {
        lineSelector = candidate;
      } else if (!doubleColonSelector && candidate) {
        // Support single-colon section/key shorthand on frames (e.g. `ev_a1b2:rows` or `sa:scout:part-2#2`)
        doubleColonSelector = candidate;
      } else {
        return undefined;
      }
    } else {
      return undefined;
    }
  }

  const displayHandle = explicitParent ? `parent:${handle}` : handle;
  return {
    rawInput,
    explicitParent,
    handle,
    displayHandle,
    ...(lineSelector ? { lineSelector } : {}),
    ...(doubleColonSelector ? { doubleColonSelector } : {}),
    ...(inlineGrep ? { inlineGrep } : {}),
    raw,
    full,
  };
}

interface StoredFrameRecord {
  canonicalId: string;
  format: "json" | "text" | string;
  storage?: string;
  blobPath?: string;
  externalPath?: string;
  snapshotPath?: string;
  path?: string;
  bytes?: number;
  dir: string;
  source: "self" | "parent" | "file";
}

function resolveCandidateFrameDirs(params: {
  sessionId?: string;
  cwd: string;
  explicitParent: boolean;
  stateHome?: string;
}): Array<{ dir: string; source: "self" | "parent" }> {
  const stateHome = params.stateHome ?? defaultFramesStateHome();
  const framesRoot = join(stateHome, "frames");
  if (!existsSync(framesRoot)) return [];

  const result: Array<{ dir: string; source: "self" | "parent" }> = [];
  const visitedDirs = new Set<string>();

  const addDir = (dir: string, source: "self" | "parent") => {
    const abs = resolve(dir);
    if (visitedDirs.has(abs) || !existsSync(abs)) return;
    visitedDirs.add(abs);
    result.push({ dir: abs, source });
  };

  const walkAncestorsFromDir = (startDir: string, startDepth = 1) => {
    let curDir = startDir;
    for (let depth = startDepth; depth <= MAX_ANCESTOR_DEPTH; depth++) {
      const dbPath = join(curDir, "frames.sqlite");
      if (!existsSync(dbPath)) break;
      let parentId: string | undefined;
      let db: DatabaseSync | undefined;
      try {
        db = new DatabaseSync(dbPath, { readOnly: true });
        try { db.exec("PRAGMA busy_timeout = 2000;"); } catch {}
        const row = db.prepare("SELECT value FROM meta WHERE key = 'parentSessionId'").get() as { value?: string } | undefined;
        if (typeof row?.value === "string" && row.value.trim()) {
          parentId = sanitizeSessionKey(row.value.trim());
        }
      } catch {
        break;
      } finally {
        try { db?.close(); } catch {}
      }
      if (!parentId) break;
      const nextDir = join(framesRoot, parentId);
      if (visitedDirs.has(resolve(nextDir)) || !existsSync(nextDir)) break;
      addDir(nextDir, "parent");
      curDir = nextDir;
    }
  };

  const cleanSession = params.sessionId ? sanitizeSessionKey(params.sessionId) : "";
  const ownDir = cleanSession ? join(framesRoot, cleanSession) : undefined;
  if (ownDir && existsSync(ownDir)) {
    if (!params.explicitParent) {
      addDir(ownDir, "self");
    }
    walkAncestorsFromDir(ownDir, 1);
  }

  // Also check explicit parent session env var (Herdr / T3 child sessions)
  const envParent = (process.env.JEITO_PARENT_SESSION_ID ?? process.env.PI_PARENT_SESSION_ID ?? "").trim();
  if (envParent) {
    const pDir = join(framesRoot, sanitizeSessionKey(envParent));
    if (existsSync(pDir)) {
      addDir(pDir, "parent");
      walkAncestorsFromDir(pDir, 2);
    }
  }

  // Check active-parents pointers matching canonical cwd
  const activePtrDir = join(framesRoot, "active-parents");
  if (existsSync(activePtrDir)) {
    try {
      const canonCwd = (() => { try { return realpathSync(params.cwd); } catch { return resolve(params.cwd); } })();
      const ptrPath = join(activePtrDir, `${hashPointerKey(canonCwd)}.json`);
      if (existsSync(ptrPath)) {
        const ptr = JSON.parse(readFileSync(ptrPath, "utf8")) as { sessionId?: string };
        if (typeof ptr?.sessionId === "string" && ptr.sessionId.trim()) {
          const pDir = join(framesRoot, sanitizeSessionKey(ptr.sessionId));
          if (existsSync(pDir)) {
            addDir(pDir, "parent");
            walkAncestorsFromDir(pDir, 2);
          }
        }
      }
    } catch {}
  }

  // Fallback: if no session matched or handle is globally unique (`ev_*`), scan recent session dirs (bounded)
  if (result.length === 0) {
    try {
      const entries = readdirSync(framesRoot, { withFileTypes: true })
        .filter(ent => ent.isDirectory() && ent.name !== "active-parents")
        .map(ent => {
          const full = join(framesRoot, ent.name);
          let mtimeMs = 0;
          try { mtimeMs = statSync(full).mtimeMs; } catch {}
          return { full, mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, 8);
      for (const ent of entries) addDir(ent.full, params.explicitParent ? "parent" : "self");
    } catch {}
  }

  return result;
}

function lookupFrameInDir(dir: string, source: "self" | "parent", handle: string): StoredFrameRecord | undefined {
  const dbPath = join(dir, "frames.sqlite");
  if (existsSync(dbPath)) {
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      try { db.exec("PRAGMA busy_timeout = 2000;"); } catch {}
      const direct = db.prepare("SELECT meta_json FROM frames WHERE canonical_id = ? LIMIT 1").get(handle) as { meta_json?: string } | undefined;
      if (direct?.meta_json) {
        const meta = JSON.parse(direct.meta_json) as Record<string, any>;
        return {
          canonicalId: String(meta.canonicalId ?? handle),
          format: String(meta.format ?? "text"),
          storage: typeof meta.storage === "string" ? meta.storage : undefined,
          blobPath: typeof meta.blobPath === "string" ? meta.blobPath : undefined,
          externalPath: typeof meta.externalPath === "string" ? meta.externalPath : undefined,
          snapshotPath: typeof meta.snapshotPath === "string" ? meta.snapshotPath : undefined,
          path: typeof meta.path === "string" ? meta.path : undefined,
          bytes: typeof meta.bytes === "number" ? meta.bytes : undefined,
          dir,
          source,
        };
      }
      const rows = db.prepare("SELECT meta_json, aliases FROM frames ORDER BY created_ms DESC, rowid DESC LIMIT 500").all() as Array<{ meta_json?: string; aliases?: string }>;
      for (const row of rows) {
        if (!row.aliases || !row.meta_json) continue;
        try {
          const aliases = JSON.parse(row.aliases) as string[];
          if (Array.isArray(aliases) && aliases.includes(handle)) {
            const meta = JSON.parse(row.meta_json) as Record<string, any>;
            return {
              canonicalId: String(meta.canonicalId ?? handle),
              format: String(meta.format ?? "text"),
              storage: typeof meta.storage === "string" ? meta.storage : undefined,
              blobPath: typeof meta.blobPath === "string" ? meta.blobPath : undefined,
              externalPath: typeof meta.externalPath === "string" ? meta.externalPath : undefined,
              snapshotPath: typeof meta.snapshotPath === "string" ? meta.snapshotPath : undefined,
              path: typeof meta.path === "string" ? meta.path : undefined,
              bytes: typeof meta.bytes === "number" ? meta.bytes : undefined,
              dir,
              source,
            };
          }
        } catch {}
      }
    } catch {
      // Ignore corrupt or locked sqlite; fall through to flat-file probe.
    } finally {
      try { db?.close(); } catch {}
    }
  }

  // Flat-file fallback (`ev_a1b2.json`, `ev_a1b2.txt`, `sa_scout.md`, `blobs/...`)
  const safeBase = handle.replace(/[^A-Za-z0-9._-]/g, "_");
  const slugOnly = handle.includes(":") ? handle.slice(handle.indexOf(":") + 1).replace(/[^A-Za-z0-9._-]/g, "_") : safeBase;
  const flatCandidates = [
    join(dir, `${handle}.json`),
    join(dir, `${handle}.txt`),
    join(dir, `${handle}.md`),
    join(dir, `${safeBase}.json`),
    join(dir, `${safeBase}.txt`),
    join(dir, `${safeBase}.md`),
    join(dir, "blobs", `${safeBase}.json`),
    join(dir, "blobs", `${safeBase}.txt`),
    join(dir, "blobs", `${safeBase}.md`),
    ...(handle.startsWith("sa:") ? [
      join(dir, `sa-${slugOnly}.md`),
      join(dir, `sa-${slugOnly}.txt`),
      join(dir, `sa_${slugOnly}.md`),
      join(dir, `sa_${slugOnly}.txt`),
    ] : []),
  ];
  for (const cand of flatCandidates) {
    if (existsSync(cand)) {
      try {
        const st = statSync(cand);
        if (!st.isFile()) continue;
        return {
          canonicalId: handle,
          format: cand.endsWith(".json") ? "json" : "text",
          storage: "blob",
          blobPath: cand,
          path: cand,
          bytes: st.size,
          dir,
          source: "file",
        };
      } catch {}
    }
  }
  return undefined;
}

function resolveBackingFile(rec: StoredFrameRecord): string | undefined {
  const candidates = [rec.blobPath, rec.externalPath, rec.snapshotPath, rec.path];
  for (const p of candidates) {
    if (!p) continue;
    const abs = isAbsolute(p) ? p : resolve(rec.dir, p);
    if (existsSync(abs)) {
      try {
        if (statSync(abs).isFile()) return abs;
      } catch {}
    }
  }
  return undefined;
}

function loadFramePayload(rec: StoredFrameRecord): { isJson: boolean; jsonValue?: unknown; rawText: string; bytes: number } {
  if (rec.storage === "tombstone") {
    throw new Error(`Read refused: secret tombstone frame cannot be read (${rec.canonicalId}).`);
  }
  const file = resolveBackingFile(rec);
  if (!file) {
    throw new Error(`Frame backing file not found for ${rec.canonicalId}.`);
  }
  const st = statSync(file);
  if (st.size > MAX_FRAME_READ_BYTES) {
    throw new Error(`Frame ${rec.canonicalId} (${Math.round(st.size / 1024)} KB) exceeds the 4 MB direct frame read ceiling.`);
  }
  const raw = readFileSync(file, "utf8");
  const { text: noBom } = stripBom(raw);
  const normalized = normalizeToLF(noBom);
  if (rec.format === "json" || file.endsWith(".json") || file.endsWith(".jsonl") || file.endsWith(".ndjson")) {
    const ext = file.endsWith(".jsonl") ? ".jsonl" : file.endsWith(".ndjson") ? ".ndjson" : ".json";
    const parsed = parseJsonOrJsonl(normalized, ext);
    if (parsed.ok) {
      let val = parsed.value;
      // Unwrap EvidenceStore `{ id, data, createdAt, bytes }` envelope if present
      if (
        !parsed.isJsonl
        && val
        && typeof val === "object"
        && !Array.isArray(val)
        && "data" in (val as Record<string, unknown>)
        && "createdAt" in (val as Record<string, unknown>)
        && ("bytes" in (val as Record<string, unknown>) || (val as Record<string, unknown>).id === rec.canonicalId)
      ) {
        val = (val as Record<string, unknown>).data;
      }
      const asText = typeof val === "string" ? normalizeToLF(val) : JSON.stringify(val, null, 2);
      return {
        isJson: typeof val !== "string",
        jsonValue: typeof val !== "string" ? val : undefined,
        rawText: redactText(asText),
        bytes: st.size,
      };
    }
  }
  return {
    isJson: false,
    rawText: redactText(normalized),
    bytes: st.size,
  };
}

interface FrameMarkdownSection {
  title: string;
  level: number;
  slug: string;
  selector: string;
  startLine: number;
  endLine: number;
}

function slugifyHeadingPart(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9\s_-]+/g, "")
    .trim()
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-");
}

function indexFrameMarkdownSections(lines: readonly string[]): FrameMarkdownSection[] {
  const headings: Array<{ title: string; level: number; slug: string; startLine: number }> = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const ch = marker[0]!;
      const len = marker.length;
      const rest = fenceMatch[2] ?? "";
      if (!inFence) {
        if (ch === "~" || !rest.includes("`")) {
          inFence = true;
          fenceChar = ch;
          fenceLen = len;
          continue;
        }
      } else if (ch === fenceChar && len >= fenceLen && /^[ \t]*$/.test(rest)) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
        continue;
      }
    }
    if (inFence) continue;
    const h = /^(#{1,6})\s+(.+?)(?:\s+#+\s*)?$/.exec(line);
    if (!h) continue;
    const level = h[1]!.length;
    const title = h[2]!.trim();
    headings.push({ title, level, slug: slugifyHeadingPart(title), startLine: i + 1 });
  }
  const sections: FrameMarkdownSection[] = [];
  const stack: Array<{ level: number; slug: string }> = [];
  for (let i = 0; i < headings.length; i++) {
    const h = headings[i]!;
    while (stack.length > 0 && stack[stack.length - 1]!.level >= h.level) stack.pop();
    const parentPath = stack.map(s => s.slug).filter(Boolean).join("/");
    const fullSlug = parentPath ? `${parentPath}/${h.slug}` : h.slug;
    const selector = `${fullSlug}#${h.level}`;
    let endLine = lines.length;
    for (let j = i + 1; j < headings.length; j++) {
      if (headings[j]!.level <= h.level) {
        endLine = headings[j]!.startLine - 1;
        break;
      }
    }
    sections.push({ title: h.title, level: h.level, slug: h.slug, selector, startLine: h.startLine, endLine });
    stack.push({ level: h.level, slug: h.slug });
  }
  return sections;
}

function resolveFrameMarkdownSection(lines: readonly string[], rawSelector: string): FrameMarkdownSection | undefined {
  const sections = indexFrameMarkdownSections(lines);
  if (sections.length === 0) return undefined;
  const cleaned = rawSelector.trim().replace(/^:+/, "").replace(/\/#(\d+)$/, "#$1").toLowerCase();
  const levelMatch = /#(\d+)$/.exec(cleaned);
  const wantedLevel = levelMatch ? Number(levelMatch[1]) : undefined;
  const wantedSlug = (levelMatch ? cleaned.slice(0, levelMatch.index) : cleaned).trim();

  // 1. Exact full selector match
  const exact = sections.find(s => s.selector === cleaned);
  if (exact) return exact;
  // 2. Exact leaf slug + level match (e.g. `part-2#2` matches `report/part-2#2`)
  if (wantedLevel !== undefined) {
    const leafLevel = sections.find(s => s.level === wantedLevel && (s.slug === wantedSlug || s.selector.endsWith(`/${wantedSlug}#${wantedLevel}`)));
    if (leafLevel) return leafLevel;
  }
  // 3. Exact slug match regardless of level
  const slugNorm = slugifyHeadingPart(wantedSlug.split("/").at(-1) ?? wantedSlug);
  const slugMatch = sections.find(s => s.slug === slugNorm || s.selector.startsWith(`${wantedSlug}#`));
  if (slugMatch) return slugMatch;
  // 4. Substring title/slug fuzzy match
  return sections.find(s =>
    (wantedLevel === undefined || s.level === wantedLevel)
    && (s.slug.includes(slugNorm) || s.title.toLowerCase().includes(wantedSlug)),
  );
}

function buildFrameGrepResult(params: {
  displayHandle: string;
  canonicalId: string;
  lines: string[];
  grepPattern: string;
  context: number;
}): ResolvedFrameReadResult {
  let re: RegExp;
  const regexLit = /^\/(.+)\/([dgimsuvy]*)$/.exec(params.grepPattern.trim());
  try {
    if (regexLit?.[1]) {
      const flags = (regexLit[2] ?? "").replace(/[gy]/g, "");
      re = new RegExp(regexLit[1], flags);
    } else {
      const hasUpper = /[A-Z]/.test(params.grepPattern);
      re = new RegExp(params.grepPattern, hasUpper ? "" : "i");
    }
  } catch {
    const escaped = params.grepPattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    re = new RegExp(escaped, "i");
  }

  const matchedLines: number[] = [];
  for (let i = 0; i < params.lines.length; i++) {
    if (re.test(params.lines[i]!)) matchedLines.push(i + 1);
  }
  const header = `[${params.displayHandle} · frame · read-only · no edit hash · grep=${JSON.stringify(params.grepPattern)} · ${matchedLines.length} match${matchedLines.length === 1 ? "" : "es"}]`;
  if (matchedLines.length === 0) {
    return {
      kind: "handled",
      text: `${header}\n0 matches across ${params.lines.length} lines.`,
      rawText: "",
      displayPath: params.displayHandle,
      canonicalId: params.canonicalId,
      lineCount: params.lines.length,
      complete: true,
      summarized: false,
    };
  }

  // Merge ±context windows
  const windows: Array<{ start: number; end: number }> = [];
  for (const ln of matchedLines) {
    const start = Math.max(1, ln - params.context);
    const end = Math.min(params.lines.length, ln + params.context);
    const prev = windows[windows.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      windows.push({ start, end });
    }
  }

  const sections = indexFrameMarkdownSections(params.lines);
  const blocks: string[] = [];
  const rawChunks: string[] = [];
  let usedBytes = Buffer.byteLength(header, "utf8");
  let shownWindows = 0;
  for (const w of windows) {
    const owner = sections.filter(s => s.startLine <= w.start && w.start <= s.endLine).at(-1);
    const body = params.lines.slice(w.start - 1, w.end).map((l, idx) => `${w.start + idx}:${l}`).join("\n");
    const block = owner ? `Within: ${"#".repeat(owner.level)} ${owner.title}\n${body}` : body;
    const blockBytes = Buffer.byteLength(block, "utf8") + 4;
    if (shownWindows > 0 && usedBytes + blockBytes > MAX_FRAME_TEXT_OUTPUT_BYTES) break;
    blocks.push(block);
    rawChunks.push(params.lines.slice(w.start - 1, w.end).join("\n"));
    usedBytes += blockBytes;
    shownWindows++;
  }
  const omitted = windows.length - shownWindows;
  const footer = omitted > 0 ? `\n\n… (+${omitted} more match windows omitted for 40 KB cap; narrow grep or slice :start..end)` : "";
  return {
    kind: "handled",
    text: `${header}\n${blocks.join("\n…\n")}${footer}`,
    rawText: rawChunks.join("\n"),
    displayPath: params.displayHandle,
    canonicalId: params.canonicalId,
    lineCount: params.lines.length,
    complete: omitted === 0,
    summarized: false,
    details: { frame: true, canonicalId: params.canonicalId, readOnly: true, matchedWindows: shownWindows, totalWindows: windows.length },
  };
}

/**
 * Resolve a saved FrameStore / subagent URI (`sa:`, `ev_`, `frame:`, `web:`, `sh:`)
 * read-only against `~/.pi/navigation/frames/<sessionId>/` and parent frame dirs.
 * Strictly mints NO edit `#HASH` since frames are read-only outputs.
 */
export function resolveFrameRead(params: {
  rawPath: string;
  cwd: string;
  sessionId?: string;
  grep?: string;
  context?: number;
  stateHome?: string;
}): ResolvedFrameReadResult | undefined {
  const parsed = parseFrameUri(params.rawPath);
  if (!parsed) {
    if (looksLikeFrameUri(params.rawPath)) {
      const display = String(params.rawPath ?? "").trim();
      const msg = `Invalid or out-of-bounds frame URI: ${display}`;
      return {
        kind: "error",
        displayPath: display,
        refused: true,
        text: msg,
        error: msg,
      };
    }
    return undefined;
  }

  const dirs = resolveCandidateFrameDirs({
    sessionId: params.sessionId,
    cwd: params.cwd,
    explicitParent: parsed.explicitParent,
    stateHome: params.stateHome,
  });

  let rec: StoredFrameRecord | undefined;
  for (const cand of dirs) {
    rec = lookupFrameInDir(cand.dir, cand.source, parsed.handle);
    if (rec) break;
  }

  // Secondary fallback for globally unique `ev_*` across all frame dirs under stateHome
  if (!rec && parsed.handle.startsWith("ev_")) {
    const framesRoot = join(params.stateHome ?? defaultFramesStateHome(), "frames");
    if (existsSync(framesRoot)) {
      try {
        for (const ent of readdirSync(framesRoot, { withFileTypes: true })) {
          if (!ent.isDirectory() || ent.name === "active-parents") continue;
          const d = join(framesRoot, ent.name);
          rec = lookupFrameInDir(d, "parent", parsed.handle);
          if (rec) break;
        }
      } catch {}
    }
  }

  if (!rec) {
    return {
      kind: "not_found",
      displayPath: parsed.displayHandle,
      text: `Frame not found: ${parsed.displayHandle} (searched session and parent frame dirs read-only).`,
      error: `Frame not found: ${parsed.displayHandle}`,
    };
  }

  let payload: ReturnType<typeof loadFramePayload>;
  try {
    payload = loadFramePayload(rec);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      kind: "error",
      displayPath: parsed.displayHandle,
      canonicalId: rec.canonicalId,
      refused: true,
      text: msg,
      error: msg,
    };
  }

  const effectiveGrep = params.grep ?? parsed.inlineGrep;
  const lines = splitLogicalLines(payload.rawText).lines;

  // 1. Grep filter on frame text
  if (effectiveGrep) {
    return buildFrameGrepResult({
      displayHandle: parsed.displayHandle,
      canonicalId: rec.canonicalId,
      lines,
      grepPattern: effectiveGrep,
      context: Math.max(0, Math.min(20, Math.trunc(params.context ?? 3))),
    });
  }

  // 2. JSON table/row selector on JSON frames (e.g. `ev_a1b2::rows[status=error]{id,msg}`)
  if (payload.isJson && payload.jsonValue !== undefined && parsed.doubleColonSelector && !parsed.raw) {
    const selWithPrefix = parsed.doubleColonSelector.startsWith("::") ? parsed.doubleColonSelector : `::${parsed.doubleColonSelector}`;
    const parsedDataSel = parseDataSelector(selWithPrefix);
    if (parsedDataSel) {
      const projection = projectDataSlice(payload.jsonValue, selWithPrefix, { defaultPreviewRows: 20 });
      const header = `[${parsed.displayHandle} · JSON frame · read-only · no edit hash · ${projection.shownRows}/${projection.matchedRows} rows (of ${projection.totalRows})]`;
      const parts = [
        ...(projection.partialBanner ? [projection.partialBanner] : []),
        header,
        `Shape: ${projection.digest.compact}`,
        projection.gcf,
        ...(projection.elidedColumns.length > 0 ? [`Elided >200B columns: ${projection.elidedColumns.join(", ")}`] : []),
      ];
      const outText = redactText(parts.join("\n"));
      return {
        kind: "handled",
        text: outText,
        rawText: projection.gcf,
        displayPath: parsed.displayHandle,
        canonicalId: rec.canonicalId,
        format: "json",
        lineCount: lines.length,
        complete: true,
        summarized: false,
        details: {
          frame: true,
          canonicalId: rec.canonicalId,
          readOnly: true,
          tableName: projection.tableName,
          totalRows: projection.totalRows,
          matchedRows: projection.matchedRows,
          shownRows: projection.shownRows,
        },
      };
    }
    const filtered = projectFilteredFrameJsonTable(payload.jsonValue, parsed.doubleColonSelector, parsed.displayHandle, rec.canonicalId, lines.length);
    if (filtered) return filtered;
  }

  // 3. Markdown section selector on frame text (e.g. `sa:scout::part-2#2`)
  if (parsed.doubleColonSelector) {
    const section = resolveFrameMarkdownSection(lines, parsed.doubleColonSelector);
    if (section) {
      const slice = lines.slice(section.startLine - 1, section.endLine);
      if (parsed.raw) {
        const rawSlice = slice.join("\n");
        return {
          kind: "handled",
          text: rawSlice,
          rawText: rawSlice,
          displayPath: parsed.displayHandle,
          canonicalId: rec.canonicalId,
          lineCount: lines.length,
          complete: true,
          summarized: false,
          details: { frame: true, canonicalId: rec.canonicalId, readOnly: true, section: section.selector },
        };
      }
      const header = `[${parsed.displayHandle}::${section.selector} · frame · read-only · no edit hash · L${section.startLine}..L${section.endLine}]`;
      const body = slice.map((l, i) => `${section.startLine + i}:${l}`).join("\n");
      return {
        kind: "handled",
        text: `${header}\n${body}`,
        rawText: slice.join("\n"),
        displayPath: parsed.displayHandle,
        canonicalId: rec.canonicalId,
        lineCount: lines.length,
        complete: true,
        summarized: false,
        details: { frame: true, canonicalId: rec.canonicalId, readOnly: true, section: section.selector },
      };
    }
    // If JSON key path on object (e.g. `ev_a1b2::summary`), project that top-level key cleanly
    if (payload.isJson && payload.jsonValue && typeof payload.jsonValue === "object" && !Array.isArray(payload.jsonValue)) {
      const obj = payload.jsonValue as Record<string, unknown>;
      const key = parsed.doubleColonSelector.trim();
      if (Object.prototype.hasOwnProperty.call(obj, key)) {
        const val = obj[key];
        const formatted = redactText(typeof val === "string" ? val : JSON.stringify(val, null, 2));
        const header = `[${parsed.displayHandle}::${key} · JSON frame · read-only · no edit hash]`;
        return {
          kind: "handled",
          text: parsed.raw ? formatted : `${header}\n${formatted}`,
          rawText: formatted,
          displayPath: parsed.displayHandle,
          canonicalId: rec.canonicalId,
          format: "json",
          lineCount: lines.length,
          complete: true,
          summarized: false,
          details: { frame: true, canonicalId: rec.canonicalId, readOnly: true, key },
        };
      }
    }
    const available = indexFrameMarkdownSections(lines).slice(0, 8).map(s => `::${s.selector} (${s.startLine}..${s.endLine})`);
    const availHint = available.length > 0 ? ` Available sections: ${available.join(", ")}.` : "";
    return {
      kind: "error",
      displayPath: parsed.displayHandle,
      canonicalId: rec.canonicalId,
      refused: true,
      text: `Read refused: selector ${JSON.stringify(parsed.doubleColonSelector)} was not found in frame ${parsed.displayHandle}.${availHint}`,
      error: `selector ${JSON.stringify(parsed.doubleColonSelector)} not found in ${parsed.displayHandle}`,
    };
  }

  // 4. Explicit line range slice (e.g. `sa:scout:20..65`)
  if (parsed.lineSelector) {
    let intervals: Array<{ start: number; end: number }>;
    try {
      intervals = parseLineRanges(parsed.lineSelector, lines.length);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { kind: "error", displayPath: parsed.displayHandle, canonicalId: rec.canonicalId, refused: true, text: msg, error: msg };
    }
    const rawBody = intervals.map(iv => lines.slice(iv.start - 1, iv.end).join("\n")).join("\n");
    if (parsed.raw) {
      return {
        kind: "handled",
        text: rawBody,
        rawText: rawBody,
        displayPath: parsed.displayHandle,
        canonicalId: rec.canonicalId,
        lineCount: lines.length,
        complete: true,
        summarized: false,
        details: { frame: true, canonicalId: rec.canonicalId, readOnly: true, intervals },
      };
    }
    const numbered = intervals
      .map(iv => lines.slice(iv.start - 1, iv.end).map((l, idx) => `${iv.start + idx}:${l}`).join("\n"))
      .join("\n…\n");
    const rangeNote = intervals.length === 1
      ? `lines ${intervals[0]!.start}..${intervals[0]!.end} of ${lines.length}`
      : `${lines.length}L`;
    const header = `[${parsed.displayHandle} · frame · read-only · no edit hash · ${rangeNote}]`;
    return {
      kind: "handled",
      text: `${header}\n${numbered}`,
      rawText: rawBody,
      displayPath: parsed.displayHandle,
      canonicalId: rec.canonicalId,
      lineCount: lines.length,
      complete: true,
      summarized: false,
      details: { frame: true, canonicalId: rec.canonicalId, readOnly: true, intervals },
    };
  }

  // 5. Bare JSON frame with large collection -> compact ShapeDigest v2 preview!
  if (payload.isJson && payload.jsonValue !== undefined && !parsed.raw && !parsed.full) {
    const primary = detectPrimaryDataCollection(payload.jsonValue);
    if (primary && primary.rows.length >= 20 && Buffer.byteLength(payload.rawText, "utf8") > 8 * 1024) {
      const projection = projectDataSlice(payload.jsonValue, undefined, { defaultPreviewRows: 8 });
      const header = `[${parsed.displayHandle} · JSON frame · read-only · no edit hash · ${projection.shownRows}/${projection.matchedRows} rows (of ${projection.totalRows})]`;
      const sliceHint = `Slice: read("${parsed.displayHandle}::${projection.tableName}[col=val]{col1,col2}") or read("${parsed.displayHandle}:1..80")`;
      const outText = redactText([header, `Shape: ${projection.digest.compact}`, projection.gcf, sliceHint].join("\n"));
      return {
        kind: "handled",
        text: outText,
        rawText: projection.gcf,
        displayPath: parsed.displayHandle,
        canonicalId: rec.canonicalId,
        format: "json",
        lineCount: lines.length,
        complete: false,
        summarized: true,
        details: { frame: true, canonicalId: rec.canonicalId, readOnly: true, totalRows: projection.totalRows },
      };
    }
  }

  // 6. Bare frame read (bounded cleanly to <=40 KB with exact `:start..end` continuation)
  if (parsed.raw) {
    return {
      kind: "handled",
      text: payload.rawText,
      rawText: payload.rawText,
      displayPath: parsed.displayHandle,
      canonicalId: rec.canonicalId,
      lineCount: lines.length,
      complete: true,
      summarized: false,
      details: { frame: true, canonicalId: rec.canonicalId, readOnly: true },
    };
  }

  const header = `[${parsed.displayHandle} · frame · read-only · no edit hash · ${lines.length}L]`;
  let usedBytes = Buffer.byteLength(header, "utf8") + 120;
  const shown: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const row = `${i + 1}:${lines[i]!}`;
    const rowBytes = Buffer.byteLength(row, "utf8") + 1;
    if (shown.length > 0 && usedBytes + rowBytes > MAX_FRAME_TEXT_OUTPUT_BYTES) break;
    shown.push(row);
    usedBytes += rowBytes;
  }
  const complete = shown.length >= lines.length;
  const continuation = complete
    ? ""
    : `\n\nDelivered lines 1..${shown.length} of ${lines.length}; continue: read("${parsed.displayHandle}:${shown.length + 1}..${lines.length}")`;
  return {
    kind: "handled",
    text: `${header}\n${shown.join("\n")}${continuation}`,
    rawText: lines.slice(0, shown.length).join("\n"),
    displayPath: parsed.displayHandle,
    canonicalId: rec.canonicalId,
    lineCount: lines.length,
    complete,
    summarized: !complete,
    details: { frame: true, canonicalId: rec.canonicalId, readOnly: true },
  };
}

function projectFilteredFrameJsonTable(
  jsonValue: unknown,
  rawSelector: string,
  displayHandle: string,
  canonicalId: string,
  lineCount: number,
): ResolvedFrameReadResult | undefined {
  let s = rawSelector.trim().replace(/^:+/, "");
  if (!s) return undefined;

  let range: { start: number; end: number; oneBased: boolean } | undefined;
  const trailingZero = /^(.*?):@?r(\d+)(?:\s*(?:\.\.|-)\s*(?:@?r)?(\d+))?$/i.exec(s);
  if (trailingZero) {
    s = trailingZero[1]!.trim();
    const start = Number(trailingZero[2]);
    const end = trailingZero[3] !== undefined ? Number(trailingZero[3]) : start;
    range = { start, end, oneBased: false };
  } else {
    const trailingOne = /^(.*?):(\d+)\s*(?:\.\.|-)\s*(\d+)$/.exec(s);
    if (trailingOne) {
      s = trailingOne[1]!.trim();
      range = { start: Number(trailingOne[2]), end: Number(trailingOne[3]), oneBased: true };
    }
  }

  let table: string | undefined;
  let idx = 0;
  const tableMatch = /^([A-Za-z_$][A-Za-z0-9_$.-]*)/.exec(s);
  if (tableMatch) {
    table = tableMatch[1];
    idx = tableMatch[0].length;
  }
  const predicates: Array<{ field: string; op: string; rawVal: string }> = [];
  let columns: string[] | undefined;
  while (idx < s.length) {
    while (idx < s.length && /\s/.test(s[idx]!)) idx++;
    if (idx >= s.length) break;
    const ch = s[idx]!;
    if (ch === "[") {
      const close = s.indexOf("]", idx + 1);
      if (close < 0) return undefined;
      const body = s.slice(idx + 1, close).trim();
      for (const clause of body.split(/\s*,\s*/).filter(Boolean)) {
        const m = /^([A-Za-z0-9_$.-]+)\s*(!=|>=|<=|=|~|>|<)\s*(.+)$/.exec(clause);
        if (!m) return undefined;
        predicates.push({
          field: m[1]!,
          op: m[2]!,
          rawVal: m[3]!.trim().replace(/^(['"])(.*)\1$/, "$2"),
        });
      }
      idx = close + 1;
    } else if (ch === "{") {
      const close = s.indexOf("}", idx + 1);
      if (close < 0) return undefined;
      columns = s.slice(idx + 1, close).split(",").map(c => c.trim()).filter(Boolean);
      idx = close + 1;
    } else {
      return undefined;
    }
  }
  if (predicates.length === 0 && !columns) return undefined;

  let rows: unknown[] | undefined;
  let resolvedTable = table ?? "rows";
  if (Array.isArray(jsonValue)) {
    rows = jsonValue;
  } else if (jsonValue && typeof jsonValue === "object") {
    const obj = jsonValue as Record<string, unknown>;
    if (table && Array.isArray(obj[table])) {
      rows = obj[table] as unknown[];
    } else {
      const primary = detectPrimaryDataCollection(jsonValue);
      if (primary && (!table || primary.tableName === table || table === "rows")) {
        rows = primary.rows;
        resolvedTable = primary.tableName;
      }
    }
  }
  if (!rows) return undefined;

  const readPath = (row: unknown, field: string): unknown => {
    let cur: unknown = row;
    for (const part of field.split(".")) {
      if (cur && typeof cur === "object" && !Array.isArray(cur)) {
        cur = (cur as Record<string, unknown>)[part];
      } else {
        return undefined;
      }
    }
    return cur;
  };

  const matched = rows.filter(row =>
    predicates.every(p => {
      const val = readPath(row, p.field);
      const str = val === undefined || val === null ? "" : String(val);
      if (p.op === "=") return str === p.rawVal;
      if (p.op === "!=") return str !== p.rawVal;
      if (p.op === "~") return str.toLowerCase().includes(p.rawVal.toLowerCase());
      const nVal = Number(val);
      const nTarget = Number(p.rawVal);
      if (!Number.isFinite(nVal) || !Number.isFinite(nTarget)) return false;
      if (p.op === ">") return nVal > nTarget;
      if (p.op === ">=") return nVal >= nTarget;
      if (p.op === "<") return nVal < nTarget;
      if (p.op === "<=") return nVal <= nTarget;
      return false;
    }),
  );

  const sliced = range
    ? (() => {
        const startIdx = range.oneBased ? Math.max(0, range.start - 1) : Math.max(0, range.start);
        const endIdx = range.oneBased ? range.end : range.end + 1;
        return matched.slice(startIdx, endIdx);
      })()
    : matched.slice(0, 50);

  const projected = columns && columns.length > 0
    ? sliced.map(row => {
        const out: Record<string, unknown> = {};
        for (const col of columns!) out[col] = readPath(row, col);
        return out;
      })
    : sliced;

  const colsList = columns && columns.length > 0
    ? columns
    : [...new Set(projected.flatMap(r => (r && typeof r === "object" && !Array.isArray(r) ? Object.keys(r as Record<string, unknown>) : [])))].slice(0, 12);
  const formatCell = (v: unknown): string => {
    if (v === null || v === undefined) return "";
    const raw = typeof v === "string" ? v : JSON.stringify(v);
    return raw.length > 160 ? `${raw.slice(0, 157)}…` : raw;
  };
  const gcfLines: string[] = [];
  if (colsList.length > 0) {
    gcfLines.push(`${resolvedTable}[${projected.length}]{${colsList.join(",")}}:`);
    for (const item of projected) {
      const cells = colsList.map(c => formatCell(readPath(item, c)));
      gcfLines.push(`  ${cells.join(" | ")}`);
    }
  } else {
    gcfLines.push(JSON.stringify(projected, null, 2));
  }
  const gcf = redactText(gcfLines.join("\n"));
  const header = `[${displayHandle} · JSON frame · read-only · no edit hash · ${projected.length}/${matched.length} rows (of ${rows.length})]`;
  return {
    kind: "handled",
    text: `${header}\n${gcf}`,
    rawText: gcf,
    displayPath: displayHandle,
    canonicalId,
    format: "json",
    lineCount,
    complete: projected.length === matched.length,
    summarized: projected.length < matched.length,
    details: {
      frame: true,
      canonicalId,
      readOnly: true,
      tableName: resolvedTable,
      totalRows: rows.length,
      matchedRows: matched.length,
      shownRows: projected.length,
    },
  };
}
