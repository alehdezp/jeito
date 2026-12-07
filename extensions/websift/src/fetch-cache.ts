// ADR-002.003 owns persistent page caching, smart views, tolerant URL grouping,
// pattern search, and bounded crawl manifests.
// Cache lives indefinitely under <cwd>/.cache/web/<host>/; files stay flat per host.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse, stringify } from "yaml";
import { isJsonContentType, isYamlContentType } from "./fetch-handlers/structured.ts";
import { createHtmlQueryHandle } from "./html-dom.ts";
import { bodyLacksSsrDatasetRows, extractSsrHydrationDatasets, formatSsrDatasetsMarkdown } from "./ssr-hydration-extract.ts";
import { nativeMarkdownOutline } from "./pi-nav-outline.ts";

export const TOKEN_CHARS = 4; // deterministic ceil(chars/4) token estimate
export const FULL_CONTENT_TOKEN_CAP = 5_000; // universal: full body only when it fits the model-visible source budget (schema v2)
export const SECTION_EXCERPT_CHARS = 300; // ~75 estimated tokens under each section
export const SMART_VIEW_TOKEN_CAP = 2_000;
export const HEADING_CAP = 10;
export const MAX_EXPLICIT_BATCH = 10;
export const MAX_CRAWL_PAGES = 25;
export const MAX_CRAWL_BYTES = 50 * 1024 * 1024;
export const MAX_HTML_SIDECAR_BYTES = 8 * 1024 * 1024;
export const STALE_CACHE_DAYS = 7;
export const STALE_CACHE_MS = STALE_CACHE_DAYS * 24 * 60 * 60 * 1000;

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / TOKEN_CHARS);
}

// ---------------------------------------------------------------------------
// Tolerant URL input: grouped strings, escapes, query-value protection, relative
// resolution, canonicalization, dedupe, and the explicit batch cap.
// ---------------------------------------------------------------------------

const ABSOLUTE_START = /^(?:https?:\/\/|\/)/;

/** Split a grouped URL string on unescaped comma/semicolon. Once a token contains
 *  `?` or `#`, a separator only splits when the following non-space text begins
 *  with http://, https://, or /; otherwise it belongs to the query/fragment value. */
export function splitGrouped(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let escaped = false;
  let hasQueryish = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (escaped) { current += ch; escaped = false; continue; }
    if (ch === "\\") { escaped = true; continue; }
    if (ch === "?" || ch === "#") hasQueryish = true;
    if (ch === "," || ch === ";") {
      if (hasQueryish) {
        let j = i + 1;
        while (j < input.length && /\s/.test(input[j]!)) j++;
        if (ABSOLUTE_START.test(input.slice(j))) {
          tokens.push(current); current = ""; hasQueryish = false; continue;
        }
        current += ch; // separator is part of the query value
        continue;
      }
      tokens.push(current); current = "";
      continue;
    }
    current += ch;
  }
  tokens.push(current);
  return tokens.map((token) => token.trim()).filter(Boolean);
}

export interface NormalizedUrls { urls: string[]; truncated: number; invalidCount: number }

/** Flatten string/array inputs, group-split each string, resolve relative tokens
 *  against the current HTTP(S) origin, canonicalize, drop fragments, dedupe, and
 *  visibly cap explicit batches at MAX_EXPLICIT_BATCH. */
export function normalizeUrls(raw: Array<string | string[]>, opts?: { alreadySplit?: boolean }): NormalizedUrls {
  const seen = new Set<string>();
  const urls: string[] = [];
  let origin: URL | undefined;
  let invalidCount = 0;
  for (const item of raw) {
    const group = Array.isArray(item) ? item : [item];
    for (const value of group) {
      const parts = opts?.alreadySplit ? [value ?? ""].map((t) => t.trim()).filter(Boolean) : splitGrouped(value ?? "");
      for (const token of parts) {
        let canonical: string | undefined;
        try {
          const u = /^https?:\/\//i.test(token) ? new URL(token) : origin ? new URL(token, origin) : null;
          if (u && (u.protocol === "http:" || u.protocol === "https:")) {
            u.hash = "";
            canonical = u.href;
            origin = new URL(u.origin + "/");
          }
        } catch { /* invalid token */ }
        if (canonical && !seen.has(canonical)) { seen.add(canonical); urls.push(canonical); }
        else if (!canonical) invalidCount++;
      }
    }
  }
  const truncated = Math.max(0, urls.length - MAX_EXPLICIT_BATCH);
  return { urls: urls.slice(0, MAX_EXPLICIT_BATCH), truncated, invalidCount };
}

// ---------------------------------------------------------------------------
// Secret-safe URL display/metadata.
// ---------------------------------------------------------------------------

const SECRET_QUERY_KEY = /(?:^|[_-])(?:api_?key|access_?token|refresh_?token|token|secret|credential|password|passwd|auth|authorization|signature|sig)(?:$|[_-])/i;

/** Strip URL userinfo and replace recognized secret query values with [redacted]. */
export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    u.username = "";
    u.password = "";
    for (const key of [...u.searchParams.keys()]) if (SECRET_QUERY_KEY.test(key)) u.searchParams.set(key, "[redacted]");
    return u.href;
  } catch {
    return url;
  }
}

function redactTitle(title: string): string {
  try { new URL(title); return redactUrl(title); } catch { return title; }
}

function extractUrlSecrets(rawUrl: string): string[] {
  const secrets: string[] = [];
  try {
    const u = new URL(rawUrl);
    if (u.password && u.password.length >= 4) secrets.push(u.password);
    for (const [key, value] of u.searchParams.entries()) {
      if (SECRET_QUERY_KEY.test(key) && value.length >= 4) secrets.push(value);
    }
  } catch { /* ignore invalid URLs */ }
  return secrets;
}

/** Redact URL-carried credentials/tokens (and any explicit secrets) from raw HTML before persisting. */
export function redactHtmlSecrets(html: string, urls: readonly string[], extraSecrets: readonly string[] = []): string {
  const candidates = new Set<string>();
  for (const url of urls) {
    for (const secret of extractUrlSecrets(url)) {
      candidates.add(secret);
      const encoded = encodeURIComponent(secret);
      if (encoded !== secret) candidates.add(encoded);
    }
  }
  for (const secret of extraSecrets) {
    if (typeof secret === "string" && secret.length >= 4) candidates.add(secret);
  }
  if (candidates.size === 0) return html;
  let sanitized = html;
  // Redact longer tokens first so partial substrings cannot mask longer secrets.
  for (const secret of [...candidates].sort((a, b) => b.length - a.length)) {
    if (sanitized.includes(secret)) sanitized = sanitized.split(secret).join("[redacted]");
  }
  return sanitized;
}

// ---------------------------------------------------------------------------
// Persistent cache: identity (canonical URL + extraction mode), flat per-host
// files with a short SHA-256 suffix, atomic 0600 writes, YAML frontmatter.
// ---------------------------------------------------------------------------

export interface CacheMeta {
  sourceUrl: string;
  canonicalUrl: string;
  created: string;
  updated: string;
  fetchedAt: string;
  provider: string;
  fetchMode: string;
  contentHash: string;
  estimatedTokens: number;
  extract: string;
  title: string;
  contentType?: string;
  pattern?: string;
  crawlSeed?: string;
  description?: string;
  author?: string;
  language?: string;
  wordCount?: number;
  htmlHash?: string;
}

export interface CacheEntry { path: string; htmlPath?: string; domCue?: string; meta: CacheMeta; body: string; bodyStartLine: number; mtimeMs?: number }

function summarizeHtmlDom(html: string): { domCue?: string; hydrationCount: number; hydrationKinds: string[] } {
  if (!html || !/<table\b|application\/ld\+json|application\/json|__NEXT_DATA__|__NUXT__|__next_f/i.test(html)) {
    return { hydrationCount: 0, hydrationKinds: [] };
  }
  try {
    const $ = createHtmlQueryHandle(html);
    const tables = $("table").length;
    const jsonLd = $.jsonLd().length;
    const hydration = $.hydration();
    const hydrationKinds = [...new Set(hydration.map((h) => h.kind))];
    if (tables === 0 && jsonLd === 0 && hydration.length === 0) {
      return { hydrationCount: 0, hydrationKinds: [] };
    }
    if (hydration.length === 0) {
      return {
        domCue: `DOM: ${tables} table(s), ${jsonLd} JSON-LD block(s) -> wf.tables() / wf.jsonLd()`,
        hydrationCount: 0,
        hydrationKinds: [],
      };
    }
    const counts: string[] = [];
    const verbs: string[] = [];
    if (tables > 0 || jsonLd > 0) {
      counts.push(`${tables} table(s), ${jsonLd} JSON-LD block(s)`);
      verbs.push("wf.tables() / wf.jsonLd()");
    }
    counts.push(`${hydration.length} hydration block(s) [${hydrationKinds.join(", ")}]`);
    verbs.push("wf.hydration()");
    return {
      domCue: `DOM: ${counts.join(", ")} -> ${verbs.join(" / ")}`,
      hydrationCount: hydration.length,
      hydrationKinds,
    };
  } catch {
    return { hydrationCount: 0, hydrationKinds: [] };
  }
}

function formatHtmlDomCue(html: string): string | undefined {
  return summarizeHtmlDom(html).domCue;
}

export function staleCacheNotice(entry: CacheEntry, nowMs = Date.now()): string | undefined {
  const mtimeMs = entry.mtimeMs;
  if (mtimeMs === undefined || !Number.isFinite(mtimeMs)) return undefined;
  const ageMs = nowMs - mtimeMs;
  if (ageMs <= STALE_CACHE_MS) return undefined;
  const days = Math.floor(ageMs / (24 * 60 * 60 * 1000));
  return `cached ${days}d ago — pass mode:"download" to refresh if currentness matters`;
}

export function cacheRoot(cwd: string): string {
  return join(cwd, ".cache", "web");
}

export type CacheExtension = ".md" | ".json" | ".yaml";

const ALL_CACHE_EXTENSIONS: readonly CacheExtension[] = [".json", ".yaml", ".md"];

export function cacheMetaPath(filePath: string): string {
  return `${filePath}.meta.json`;
}

/** Derive the lossless `.html` sidecar path sharing the same stem as a cached `.md` file. */
export function htmlSidecarPath(filePath: string): string {
  return filePath.replace(/\.(?:md|json|yaml)$/i, "") + ".html";
}

/** Derive the lossless `.data.json` SSR dataset sidecar path sharing the same stem as a cached `.md` file. */
export function dataSidecarPath(filePath: string): string {
  return filePath.replace(/\.(?:md|json|yaml)$/i, "") + ".data.json";
}

function structuredCacheExtension(contentType?: string): ".json" | ".yaml" | undefined {
  if (isJsonContentType(contentType)) return ".json";
  if (isYamlContentType(contentType)) return ".yaml";
  return undefined;
}

export function cachePath(canonicalUrl: string, extract: string, root: string, ext: CacheExtension = ".md"): string {
  const u = new URL(canonicalUrl);
  const segments = u.pathname.split("/").filter(Boolean);
  const base = (segments.length ? segments.join("_") : "index").replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 120) || "index";
  const digest = createHash("sha256").update(`${canonicalUrl}::${extract}`).digest("hex").slice(0, 8);
  return join(root, u.host, `${base}_${digest}${ext}`);
}

/** Resolve a Git repository or Git worktree's local common `info/exclude` file and
 *  idempotently append `/.cache/` (or relative cache path) without touching `.gitignore`. */
export function ensureGitInfoExclude(root: string): void {
  try {
    // Locate the `.cache` directory for this cache root (e.g. `<cwd>/.cache/web` -> `<cwd>/.cache`).
    let cacheDir = resolve(root);
    while (basename(cacheDir) !== ".cache") {
      const parent = dirname(cacheDir);
      if (parent === cacheDir) return; // custom non-.cache root
      cacheDir = parent;
    }

    // Walk upward from the parent of `.cache` to locate the enclosing `.git` directory or worktree pointer.
    let repoRoot = dirname(cacheDir);
    let dotGit: string | undefined;
    while (true) {
      const candidate = join(repoRoot, ".git");
      if (existsSync(candidate)) {
        dotGit = candidate;
        break;
      }
      const parent = dirname(repoRoot);
      if (parent === repoRoot) return;
      repoRoot = parent;
    }

    let commonGitDir: string;
    const st = statSync(dotGit);
    if (st.isDirectory()) {
      commonGitDir = dotGit;
    } else if (st.isFile()) {
      const pointer = readFileSync(dotGit, "utf8");
      const match = /^gitdir:\s*(.+)$/m.exec(pointer);
      if (!match?.[1]) return;
      const gitDir = resolve(repoRoot, match[1].trim());
      const commonDirFile = join(gitDir, "commondir");
      if (existsSync(commonDirFile) && statSync(commonDirFile).isFile()) {
        const relCommon = readFileSync(commonDirFile, "utf8").trim();
        commonGitDir = relCommon ? resolve(gitDir, relCommon) : gitDir;
      } else {
        commonGitDir = gitDir;
      }
    } else {
      return;
    }

    const relCache = relative(repoRoot, cacheDir).split(sep).join("/");
    if (!relCache || relCache.startsWith("..") || isAbsolute(relCache)) return;
    const normalizedRel = relCache.replace(/^\/+|\/+$/g, "");
    const pattern = `/${normalizedRel}/`;
    const equivalents = new Set([pattern, `/${normalizedRel}`, `${normalizedRel}/`, normalizedRel]);

    const excludePath = join(commonGitDir, "info", "exclude");
    let existing = "";
    if (existsSync(excludePath)) {
      existing = readFileSync(excludePath, "utf8");
      const lines = existing.split(/\r?\n/).map((line) => line.trim());
      if (lines.some((line) => equivalents.has(line))) return;
    } else {
      mkdirSync(dirname(excludePath), { recursive: true });
    }
    const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
    writeFileSync(excludePath, `${existing}${prefix}${pattern}\n`, "utf8");
  } catch {
    /* Best-effort git hygiene: never block cache writes on read-only or unusual .git layouts. */
  }
}

function atomicWrite(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(tmp, text, { mode: 0o600 });
    renameSync(tmp, path);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* temp may already have been renamed */ }
    throw error;
  }
}

function parseFrontmatter(text: string): { meta: Record<string, unknown>; body: string; bodyStartLine: number } | undefined {
  if (!text.startsWith("---\n")) return undefined;
  const end = text.indexOf("\n---\n");
  if (end < 0) return undefined;
  let meta: unknown;
  try { meta = parse(text.slice(4, end)); } catch { return undefined; }
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return undefined;
  const bodyOffset = end + 5;
  return { meta: meta as Record<string, unknown>, body: text.slice(bodyOffset), bodyStartLine: text.slice(0, bodyOffset).split("\n").length };
}

function cacheMeta(raw: Record<string, unknown>): CacheMeta | undefined {
  const requiredStrings = ["source_url", "canonical_url", "created", "updated", "fetched_at", "provider", "fetch_mode", "content_hash", "extract", "title"] as const;
  if (requiredStrings.some((key) => typeof raw[key] !== "string") || typeof raw.estimated_tokens !== "number") return undefined;
  return {
    sourceUrl: raw.source_url as string,
    canonicalUrl: raw.canonical_url as string,
    created: raw.created as string,
    updated: raw.updated as string,
    fetchedAt: raw.fetched_at as string,
    provider: raw.provider as string,
    fetchMode: raw.fetch_mode as string,
    contentHash: raw.content_hash as string,
    estimatedTokens: raw.estimated_tokens as number,
    extract: raw.extract as string,
    title: raw.title as string,
    ...(typeof raw.content_type === "string" ? { contentType: raw.content_type } : {}),
    ...(typeof raw.pattern === "string" ? { pattern: raw.pattern } : {}),
    ...(typeof raw.crawl_seed === "string" ? { crawlSeed: raw.crawl_seed } : {}),
    ...(typeof raw.description === "string" ? { description: raw.description } : {}),
    ...(typeof raw.author === "string" ? { author: raw.author } : {}),
    ...(typeof raw.language === "string" ? { language: raw.language } : {}),
    ...(typeof raw.word_count === "number" ? { wordCount: raw.word_count as number } : {}),
    ...(typeof raw.html_hash === "string" ? { htmlHash: raw.html_hash } : {}),
  };
}

function readSidecarMeta(path: string): CacheMeta | undefined {
  try {
    const raw = JSON.parse(readFileSync(cacheMetaPath(path), "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    return cacheMeta(raw as Record<string, unknown>);
  } catch {
    return undefined;
  }
}

export function readCachePath(path: string): CacheEntry | undefined {
  let text: string;
  let mtimeMs: number | undefined;
  try {
    text = readFileSync(path, "utf8");
    mtimeMs = statSync(path).mtimeMs;
  } catch { return undefined; }
  if (path.endsWith(".json") || path.endsWith(".yaml")) {
    const meta = readSidecarMeta(path);
    if (!meta || createHash("sha256").update(text).digest("hex") !== meta.contentHash) return undefined;
    return { path, meta, body: text, bodyStartLine: 1, ...(mtimeMs !== undefined ? { mtimeMs } : {}) };
  }
  const parsed = parseFrontmatter(text);
  if (!parsed) return undefined;
  const meta = cacheMeta(parsed.meta);
  if (!meta || createHash("sha256").update(parsed.body).digest("hex") !== meta.contentHash) return undefined;
  let htmlPath: string | undefined;
  let domCue: string | undefined;
  if (meta.htmlHash) {
    const candidate = htmlSidecarPath(path);
    try {
      const htmlStat = statSync(candidate);
      if (htmlStat.isFile() && htmlStat.size <= MAX_HTML_SIDECAR_BYTES) {
        const htmlText = readFileSync(candidate, "utf8");
        if (createHash("sha256").update(htmlText).digest("hex") === meta.htmlHash) {
          htmlPath = candidate;
          domCue = formatHtmlDomCue(htmlText);
        }
      }
    } catch { /* absent or unreadable sidecar */ }
  }
  return { path, ...(htmlPath ? { htmlPath } : {}), ...(domCue ? { domCue } : {}), meta, body: parsed.body, bodyStartLine: parsed.bodyStartLine, ...(mtimeMs !== undefined ? { mtimeMs } : {}) };
}

export function readCache(canonicalUrl: string, extract: string, root: string): CacheEntry | undefined {
  const redacted = redactUrl(canonicalUrl);
  for (const ext of ALL_CACHE_EXTENSIONS) {
    const entry = readCachePath(cachePath(canonicalUrl, extract, root, ext));
    if (entry && entry.meta.canonicalUrl === redacted && entry.meta.extract === extract) return entry;
  }
  return undefined;
}

export interface CacheWriteInput {
  canonicalUrl: string;
  sourceUrl: string;
  provider: string;
  fetchMode: string;
  extract: string;
  title: string;
  body: string;
  contentType?: string;
  createdAt?: string; // preserve `created` on refresh
  pattern?: string;
  crawlSeed?: string;
  description?: string;
  author?: string;
  language?: string;
  wordCount?: number;
  rawHtml?: string;
  redactSecrets?: string[];
}
export function writeCache(input: CacheWriteInput, root: string): CacheEntry {
  ensureGitInfoExclude(root);
  const existing = readCache(input.canonicalUrl, input.extract, root);
  const now = new Date().toISOString();
  const created = existing?.meta.created ?? input.createdAt ?? now;
  const ext = structuredCacheExtension(input.contentType) ?? ".md";
  const path = cachePath(input.canonicalUrl, input.extract, root, ext);
  const sidecarHtmlTarget = htmlSidecarPath(path);
  const sidecarDataTarget = dataSidecarPath(path);
  let sanitizedHtml: string | undefined;
  let htmlHash: string | undefined;
  let effectiveBody = input.body;
  let writtenDataPath: string | undefined;
  if (ext === ".md" && typeof input.rawHtml === "string" && input.rawHtml.trim().length > 0) {
    const candidateHtml = redactHtmlSecrets(input.rawHtml, [input.canonicalUrl, input.sourceUrl], input.redactSecrets);
    if (Buffer.byteLength(candidateHtml, "utf8") <= MAX_HTML_SIDECAR_BYTES) {
      sanitizedHtml = candidateHtml;
      htmlHash = createHash("sha256").update(candidateHtml).digest("hex");
      try {
        const ssrDatasets = extractSsrHydrationDatasets(sanitizedHtml);
        if (ssrDatasets.length > 0 && bodyLacksSsrDatasetRows(effectiveBody, ssrDatasets)) {
          const dataPayload = {
            sourceUrl: redactUrl(input.sourceUrl),
            canonicalUrl: redactUrl(input.canonicalUrl),
            extractedAt: now,
            datasets: ssrDatasets,
          };
          atomicWrite(sidecarDataTarget, `${JSON.stringify(dataPayload, null, 2)}\n`);
          writtenDataPath = sidecarDataTarget;
          const relDataPath = relative(root, sidecarDataTarget).replace(/\\/g, "/");
          const ssrMd = formatSsrDatasetsMarkdown(ssrDatasets, {
            dataSidecarPath: relDataPath && !relDataPath.startsWith("..") ? relDataPath : sidecarDataTarget,
          });
          if (ssrMd) {
            effectiveBody = `${effectiveBody.trimEnd()}\n\n${ssrMd}\n`;
          }
        } else {
          try { unlinkSync(sidecarDataTarget); } catch { /* absent */ }
        }
      } catch {
        // Best-effort SSR hydration extraction never breaks page caching.
      }
    }
  } else {
    try { unlinkSync(sidecarDataTarget); } catch { /* absent */ }
  }
  const meta: CacheMeta = {
    sourceUrl: redactUrl(input.sourceUrl),
    canonicalUrl: redactUrl(input.canonicalUrl),
    created,
    updated: now,
    fetchedAt: now,
    provider: input.provider,
    fetchMode: input.fetchMode,
    contentHash: createHash("sha256").update(effectiveBody).digest("hex"),
    estimatedTokens: estimateTokens(effectiveBody),
    extract: input.extract,
    title: redactTitle(input.title),
    ...(input.contentType !== undefined ? { contentType: input.contentType } : {}),
    ...(input.pattern !== undefined ? { pattern: input.pattern } : {}),
    ...(input.crawlSeed !== undefined ? { crawlSeed: redactUrl(input.crawlSeed) } : {}),
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.author !== undefined ? { author: input.author } : {}),
    ...(input.language !== undefined ? { language: input.language } : {}),
    ...(input.wordCount !== undefined ? { wordCount: input.wordCount } : {}),
    ...(htmlHash !== undefined ? { htmlHash } : {}),
  };
  const diskMeta = {
    source_url: meta.sourceUrl, canonical_url: meta.canonicalUrl, created: meta.created, updated: meta.updated,
    fetched_at: meta.fetchedAt, provider: meta.provider, fetch_mode: meta.fetchMode, content_hash: meta.contentHash,
    estimated_tokens: meta.estimatedTokens, extract: meta.extract, title: meta.title,
    ...(meta.contentType !== undefined ? { content_type: meta.contentType } : {}),
    ...(meta.pattern !== undefined ? { pattern: meta.pattern } : {}),
    ...(meta.crawlSeed !== undefined ? { crawl_seed: meta.crawlSeed } : {}),
    ...(meta.description !== undefined ? { description: meta.description } : {}),
    ...(meta.author !== undefined ? { author: meta.author } : {}),
    ...(meta.language !== undefined ? { language: meta.language } : {}),
    ...(meta.wordCount !== undefined ? { word_count: meta.wordCount } : {}),
    ...(meta.htmlHash !== undefined ? { html_hash: meta.htmlHash } : {}),
  };
  // Remove any stale sibling extension for the same URL+extract when content-type changes on refresh.
  for (const otherExt of ALL_CACHE_EXTENSIONS) {
    if (otherExt === ext) continue;
    const stalePath = cachePath(input.canonicalUrl, input.extract, root, otherExt);
    try { unlinkSync(stalePath); } catch { /* absent */ }
    try { unlinkSync(cacheMetaPath(stalePath)); } catch { /* absent */ }
  }
  let writtenHtmlPath: string | undefined;
  let domCue: string | undefined;
  let hydrationCount = 0;
  let hydrationKinds: string[] = [];
  if (sanitizedHtml !== undefined) {
    atomicWrite(sidecarHtmlTarget, sanitizedHtml);
    writtenHtmlPath = sidecarHtmlTarget;
    const domInfo = summarizeHtmlDom(sanitizedHtml);
    domCue = domInfo.domCue;
    hydrationCount = domInfo.hydrationCount;
    hydrationKinds = domInfo.hydrationKinds;
  } else {
    try { unlinkSync(sidecarHtmlTarget); } catch { /* absent */ }
  }
  const sidecarMeta = {
    url: meta.sourceUrl,
    fetchedAt: meta.fetchedAt,
    ...diskMeta,
    sha256: meta.contentHash,
    ...(writtenHtmlPath ? { htmlPath: writtenHtmlPath } : {}),
    ...(writtenDataPath ? { dataPath: writtenDataPath } : {}),
    ...(hydrationCount > 0 ? { hydrationCount, hydrationKinds } : {}),
  };
  if (ext === ".json" || ext === ".yaml") {
    atomicWrite(path, input.body);
    atomicWrite(cacheMetaPath(path), `${JSON.stringify(sidecarMeta, null, 2)}\n`);
    return { path, meta, body: input.body, bodyStartLine: 1, mtimeMs: Date.now() };
  }
  const prefix = `---\n${stringify(diskMeta)}---\n`;
  atomicWrite(path, prefix + effectiveBody);
  atomicWrite(cacheMetaPath(path), `${JSON.stringify(sidecarMeta, null, 2)}\n`);
  return { path, ...(writtenHtmlPath ? { htmlPath: writtenHtmlPath } : {}), ...(domCue ? { domCue } : {}), meta, body: effectiveBody, bodyStartLine: prefix.split("\n").length, mtimeMs: Date.now() };
}

// ---------------------------------------------------------------------------
// Smart view: source card, complete ##-##### hierarchy with cache lines,
// and bounded top-of-section excerpts. No separate link inventory.
// ---------------------------------------------------------------------------

interface Section { heading: string; text: string; headingLine?: number }

const TOC_DOT_LEADER_RE = /(?:\.{3,}\s*\d+\s*$|\s(?:\.\s){2,}\d+\s*$|\s{4,}\d+\s*$)/;
const NUMBERED_MULTI_HEADING_RE = /^(\d+(?:\.\d+)+)\.?\s+([A-Z0-9][^\n]{1,105})$/;
const RFC_TOP_HEADING_RE = /^(\d+)\.\s{2,}([A-Z][^\n]{1,105})$/;
const RFC_APPENDIX_HEADING_RE = /^(Appendix\s+[A-Z](?:\.\d+)*)\.?\s{2,}([A-Z][^\n]{1,105})$/;
const NUMBERED_ITEM_START_RE = /^\s*\d+(?:\.\d+)*\.?\s+/;

/** Recognize plain-text numbered spec section headings (e.g. RFC `12.  Streams` or `12.5.  Frames`)
 *  while strictly rejecting Markdown numbered lists and Table-of-Contents dot-leader lines. */
export function matchNumberedSpecHeading(lines: string[], idx: number): { level: number; text: string } | null {
  const line = lines[idx];
  if (!line || line[0] === " " || line[0] === "\t") return null;
  const trimmed = line.trimEnd();
  if (!trimmed || TOC_DOT_LEADER_RE.test(trimmed)) return null;
  if (idx > 0) {
    const prev = lines[idx - 1]!;
    if (prev.trim() !== "" && !prev.includes("\f")) return null;
  }
  const next = lines[idx + 1];
  if (next !== undefined && NUMBERED_ITEM_START_RE.test(next)) return null;

  const multi = NUMBERED_MULTI_HEADING_RE.exec(trimmed);
  if (multi) {
    const num = multi[1]!;
    const title = multi[2]!.trim();
    if (/[a-z]\.$/.test(title)) return null;
    return { level: Math.min(6, num.split(".").length), text: `${num}. ${title}`.replace(/\s+/g, " ") };
  }
  const top = RFC_TOP_HEADING_RE.exec(trimmed);
  if (top) {
    const num = top[1]!;
    const title = top[2]!.trim();
    if (/[a-z]\.$/.test(title)) return null;
    return { level: 1, text: `${num}. ${title}`.replace(/\s+/g, " ") };
  }
  const app = RFC_APPENDIX_HEADING_RE.exec(trimmed);
  if (app) {
    const num = app[1]!;
    const title = app[2]!.trim();
    if (/[a-z]\.$/.test(title)) return null;
    const dots = (num.match(/\./g) ?? []).length;
    return { level: Math.min(6, 1 + dots), text: `${num}. ${title}`.replace(/\s+/g, " ") };
  }
  return null;
}

function splitSections(body: string): Section[] {
  const sections: Section[] = [];
  let current: Section | null = null;
  const lines = body.split("\n");
  let inFence = false;
  let fenceChar = "";
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const fenceMatch = line.match(/^(\s*)(```|~~~)/);
    if (fenceMatch) {
      const marker = fenceMatch[2]!;
      if (!inFence) { inFence = true; fenceChar = marker; }
      else if (marker === fenceChar) { inFence = false; fenceChar = ""; }
      if (current) current.text += line + "\n";
      continue;
    }
    if (inFence) {
      if (current) current.text += line + "\n";
      continue;
    }
    // ATX heading level 2-6
    if (/^#{2,6}\s+/.test(line)) {
      if (current) sections.push(current);
      current = { heading: line, headingLine: index + 1, text: "" };
      continue;
    }
    // Setext heading (level 1 `===` or level 2 `---` underline)
    const next = lines[index + 1];
    if (next !== undefined && line.trim() && /^(=+|-+)\s*$/.test(next)) {
      const level = next.trim().startsWith("=") ? 1 : 2;
      const heading = `${"#".repeat(level)} ${line.trim()}`;
      if (level >= 2 && level <= 6) {
        if (current) sections.push(current);
        current = { heading, headingLine: index + 1, text: "" };
      } else {
        // H1 setext: treat as preamble, not a section (mirrors native H1 filter)
        if (current) current.text += line + "\n" + next + "\n";
        else {
          // no current section yet: preamble content before first H2, preserve for excerpt fallback
        }
      }
      index++; // consume underline
      continue;
    }
    const specHeading = matchNumberedSpecHeading(lines, index);
    if (specHeading) {
      if (current) sections.push(current);
      const mdLevel = Math.min(6, Math.max(2, specHeading.level + 1));
      current = { heading: `${"#".repeat(mdLevel)} ${specHeading.text}`, headingLine: index + 1, text: "" };
      continue;
    }
    if (current) current.text += line + "\n";
  }
  if (current) sections.push(current);
  return sections;
}

function excerpt(text: string, chars: number): string {
  const t = text.replace(/^\s+/, "").replace(/\s+$/, "");
  if (t.length <= chars) return t;
  const cut = t.slice(0, chars);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > chars * 0.6 ? cut.slice(0, lastSpace) : cut).trimEnd() + " …";
}
export interface MarkdownSectionSelector {
  heading: string;
  level: number;
  selector: string;
  line: number;
}

function slugifyHeading(text: string): string {
  return text
    .toLowerCase()
    .replace(/[`*_~[\]()]/g, "")
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-");
}

/** Extract fence-aware `read`-compatible `parent/heading#LEVEL` selectors from cached Markdown. */
export function extractMarkdownSectionSelectors(body: string, limit = 5): MarkdownSectionSelector[] {
  const all: MarkdownSectionSelector[] = [];
  const stack: Array<{ level: number; slug: string }> = [];
  const lines = body.split("\n");
  let inFence = false;
  let fenceChar = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fenceMatch = line.match(/^(\s*)(```|~~~)/);
    if (fenceMatch) {
      const marker = fenceMatch[2]!;
      if (!inFence) { inFence = true; fenceChar = marker; }
      else if (marker === fenceChar) { inFence = false; fenceChar = ""; }
      continue;
    }
    if (inFence) continue;
    const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (!m) continue;
    const level = m[1]!.length;
    const heading = m[2]!.trim();
    const slug = slugifyHeading(heading);
    if (!slug) continue;
    while (stack.length > 0 && stack[stack.length - 1]!.level >= level) stack.pop();
    const prefix = stack.map(item => item.slug).join("/");
    stack.push({ level, slug });
    all.push({ heading, level, selector: `${prefix ? `${prefix}/` : ""}${slug}#${level}`, line: i + 1 });
  }
  const subHeadings = all.filter(item => item.level >= 2);
  const chosen = subHeadings.length > 0 ? subHeadings : all;
  return chosen.slice(0, Math.max(0, limit));
}

function formatReadSectionSelectorsLine(path: string, body: string, maxSelectors = 4, maxLineChars = 340): string | undefined {
  if (!/\.mdx?$/i.test(path)) return undefined;
  const selectors = extractMarkdownSectionSelectors(body, maxSelectors);
  if (!selectors.length) return undefined;
  const rendered: string[] = [];
  let totalChars = "Sections: ".length;
  for (const item of selectors) {
    const token = `${path}::${item.selector}`;
    const sepLen = rendered.length > 0 ? 2 : 0;
    if (rendered.length > 0 && totalChars + sepLen + token.length > maxLineChars) break;
    rendered.push(token);
    totalChars += sepLen + token.length;
  }
  return rendered.length ? `Sections: ${rendered.join(", ")}` : undefined;
}


export interface SmartViewOptions {
  title: string;
  url: string;
  requestedUrl?: string;
  path: string;
  htmlPath?: string;
  domCue?: string;
  status: string;
  tokens: number;
  body: string;
  bodyStartLine: number;
  fetchedAt?: string;
  description?: string;
  author?: string;
  language?: string;
  wordCount?: number;
  staleNotice?: string;
}

function cacheStatusText(status: string): string {
  switch (status.replace(/_/g, " ").toLowerCase()) {
    case "cache hit":
      return "cache hit — download to refresh";
    case "fresh":
      return "fresh fetch";
    case "refresh":
      return "refreshed";
    default:
      return status;
  }
}

export function smartViewHead(opts: SmartViewOptions): string[] {
  const meta: string[] = [];
  if (opts.author) meta.push(`Author: ${opts.author}`);
  if (opts.language) meta.push(`Language: ${opts.language}`);
  if (opts.wordCount !== undefined && Number.isFinite(opts.wordCount)) meta.push(`Words: ${opts.wordCount.toLocaleString()}`);
  const sectionsLine = formatReadSectionSelectorsLine(opts.path, opts.body);
  return [
    `# ${opts.title}`,
    "",
    ...(opts.description ? [`> ${opts.description.replace(/\s*\n+\s*/g, " ").trim()}`] : []),
    ...(meta.length ? [meta.join(" · ")] : []),
    `Source: ${opts.url}`,
    ...(opts.requestedUrl && opts.requestedUrl !== opts.url ? [`Requested: ${opts.requestedUrl}`] : []),
    `Cache: ${opts.path} · ~${opts.tokens} tokens · ${cacheStatusText(opts.status)}${opts.fetchedAt ? ` · fetched ${opts.fetchedAt.slice(0, 10)}` : ""}${opts.staleNotice ? ` · ${opts.staleNotice}` : ""}`,
    ...(opts.htmlPath ? [`HTML: ${opts.htmlPath}`] : []),
    ...(opts.domCue ? [opts.domCue] : []),
    ...(sectionsLine ? [sectionsLine] : []),
    "",
  ];
}

function jsSmartViewFallback(opts: SmartViewOptions): string {
  const head = smartViewHead(opts);
  const sections = splitSections(opts.body);
  if (!sections.length) {
    const available = Math.max(0, SMART_VIEW_TOKEN_CAP * TOKEN_CHARS - head.join("\n").length);
    return [...head, excerpt(opts.body, Math.min(SECTION_EXCERPT_CHARS, available))].join("\n");
  }
  const headings = sections.map((section) => `${section.heading} (cache line ${opts.bodyStartLine - 1 + section.headingLine!})`);
  const fixed = [...head, ...headings].join("\n");
  let available = Math.max(0, SMART_VIEW_TOKEN_CAP * TOKEN_CHARS - fixed.length - 1);
  const body: string[] = [...head];
  for (let index = 0; index < sections.length; index++) {
    const section = sections[index]!;
    body.push(headings[index]!);
    if (available <= 3 || !section.text.trim()) continue;
    const part = excerpt(section.text, Math.min(SECTION_EXCERPT_CHARS, available - 2));
    if (!part) continue;
    body.push(part);
    available -= part.length + 1;
  }
  if (estimateTokens(fixed) > SMART_VIEW_TOKEN_CAP)
    body.push(`Heading hierarchy alone exceeds the normal ~${SMART_VIEW_TOKEN_CAP.toLocaleString()}-token smart-view ceiling; headings were preserved.`);
  return body.join("\n");
}

/** Synchronous smart view (JS fallback only). Used by downloadText/tests. For native outline use smartViewAsync. */
export function smartView(opts: SmartViewOptions): string {
  return jsSmartViewFallback(opts);
}

/** Async smart view: native pi-nav Markdown outline when available, JS fallback otherwise. */
export async function smartViewAsync(opts: SmartViewOptions): Promise<string> {
  const head = smartViewHead(opts);
  const native = await nativeMarkdownOutline(opts.body);
  if (native && native.trim()) {
    const rawLines = native.split("\n").filter(Boolean);
    // Filter H1: the card already shows `# title`, so level-1 headings are redundant.
    // Also keep omission notes ("(… code blocks)" / "outline truncated") verbatim.
    const filtered = rawLines.filter((line) => {
      const m = line.match(/^\s*\[(\d+)-(\d+)\]\s*(.*)$/);
      if (!m) return true;
      const title = (m[3] ?? "").trimStart();
      const level = (title.match(/^#+/)?.[0].length ?? 0);
      if (level === 1) return false;
      if (title.replace(/^#+\s+/, "").trim() === opts.title.trim()) return false;
      return true;
    });
    const outlineLines = filtered.map((line) => {
      const m = line.match(/^\s*\[(\d+)-(\d+)\]\s*(.*)$/);
      if (!m) return line;
      const start = Number(m[1]);
      const title = m[3] ?? "";
      const cacheLine = opts.bodyStartLine - 1 + start;
      return `${title} (cache line ${cacheLine})`;
    });
    const fixed = [...head, ...outlineLines].join("\n");
    if (estimateTokens(fixed) > SMART_VIEW_TOKEN_CAP) {
      return [...head, ...outlineLines, `Heading hierarchy alone exceeds the normal ~${SMART_VIEW_TOKEN_CAP.toLocaleString()}-token smart-view ceiling; headings were preserved.`].join("\n");
    }
    // Excerpts: map native heading -> JS section text by normalized title.
    // Native truncates titles at 80 chars with "…"; normalize both sides to avoid map misses.
    const normalize = (s: string) => s.replace(/^#+\s+/, "").replace(/\s+/g, " ").trim().toLowerCase();
    const nativeTitle = (line: string) => line.replace(/\s*\(cache line.*/, "").trim();
    const sections = splitSections(opts.body);
    const sectionByTitle = new Map<string, typeof sections[number]>();
    for (const s of sections) {
      const key = normalize(s.heading);
      if (!sectionByTitle.has(key)) sectionByTitle.set(key, s);
    }
    // For truncated native titles, also index by truncated prefix
    const sectionByTruncated = new Map<string, typeof sections[number]>();
    for (const s of sections) {
      const norm = normalize(s.heading);
      const truncated = norm.length > 77 ? norm.slice(0, 77) : norm;
      if (!sectionByTruncated.has(truncated)) sectionByTruncated.set(truncated, s);
    }
    let available = Math.max(0, SMART_VIEW_TOKEN_CAP * TOKEN_CHARS - fixed.length - 1);
    const body: string[] = [...head];
    const used = new Set<typeof sections[number]>();
    for (const outlineLine of outlineLines) {
      body.push(outlineLine);
      if (available <= 3) continue;
      if (!outlineLine.includes("cache line")) continue; // omission notes have no excerpt
      const key = normalize(nativeTitle(outlineLine));
      let sec = sectionByTitle.get(key);
      if (!sec) {
        // Native truncates long titles: try truncated prefix lookup
        const truncatedKey = key.length > 77 ? key.slice(0, 77) : key;
        sec = sectionByTruncated.get(truncatedKey);
      }
      if (!sec) {
        // Fallback: prefix match (native "X..." vs full "XXXX...")
        const stripped = key.replace(/\.\.\.$/, "").trim();
        if (stripped.length >= 20) {
          for (const [k, v] of sectionByTitle) {
            if (k.startsWith(stripped) || stripped.startsWith(k)) { sec = v; break; }
          }
        }
      }
      if (!sec || used.has(sec) || !sec.text.trim()) continue;
      used.add(sec);
      const part = excerpt(sec.text, Math.min(SECTION_EXCERPT_CHARS, available - 2));
      if (!part) continue;
      body.push(part);
      available -= part.length + 1;
    }
    return body.join("\n");
  }
  return jsSmartViewFallback(opts);
}
export function leadingHeadings(body: string, limit = HEADING_CAP): string[] {
  return splitSections(body).map(s => s.heading).slice(0, limit);
}
// ---------------------------------------------------------------------------
// Crawl manifest (JSON, flat in the host folder).
// ---------------------------------------------------------------------------

/** Compact batch card: title + description + url + cache path, then only `##`
 *  headings with the cache-line range to read each. Keeps multi-source results
 *  scannable instead of repeating full smart views. */
export function smartViewIndex(opts: SmartViewOptions): string {
  const sections = splitSections(opts.body);
  const h2 = sections.filter((s) => /^##\s+/.test(s.heading));
  const offset = opts.bodyStartLine - 1;
  const bodyLineCount = opts.body.split("\n").length;
  const sectionsLine = formatReadSectionSelectorsLine(opts.path, opts.body);
  const lines: string[] = [
    `### ${opts.title}`,
    ...(opts.description ? [`> ${opts.description.replace(/\s*\n+\s*/g, " ").trim()}`] : []),
    `Source: ${opts.url}`,
    ...(opts.requestedUrl && opts.requestedUrl !== opts.url ? [`Requested: ${opts.requestedUrl}`] : []),
    `Cache: ${opts.path} · ~${opts.tokens} tokens · ${cacheStatusText(opts.status)}${opts.fetchedAt ? ` · fetched ${opts.fetchedAt.slice(0, 10)}` : ""}${opts.staleNotice ? ` · ${opts.staleNotice}` : ""}`,
    ...(opts.htmlPath ? [`HTML: ${opts.htmlPath}`] : []),
    ...(opts.domCue ? [opts.domCue] : []),
    ...(sectionsLine ? [sectionsLine] : []),
  ];
  if (!h2.length) {
    lines.push("(no ## sections)");
    return lines.join("\n");
  }
  for (let i = 0; i < h2.length; i++) {
    const s = h2[i]!;
    const start = offset + s.headingLine!;
    const end = i + 1 < h2.length ? offset + h2[i + 1]!.headingLine! - 1 : offset + bodyLineCount;
    const text = s.heading.replace(/^##\s+/, "");
    lines.push(`## ${text} (read ${start}-${end}) · ${opts.path}:${start}..${end}`);
  }
  return lines.join("\n");
}

export function writeCrawlManifest(host: string, seed: string, data: unknown, root: string): string {
  ensureGitInfoExclude(root);
  const digest = createHash("sha256").update(seed).digest("hex").slice(0, 8);
  const path = join(root, host, `_crawl_${digest}.json`);
  atomicWrite(path, JSON.stringify(data, null, 2) + "\n");
  return path;
}
