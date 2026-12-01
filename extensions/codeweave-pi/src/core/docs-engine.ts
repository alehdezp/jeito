// Owned zero-GGUF Markdown documentation search engine (PINNED entry point).
// Storage: Node built-in `node:sqlite` (`DatabaseSync`) with FTS5 + `s1_cache`.
// Local semantic vectors (optional): `pi-nav` `model2vec` (`pi_nav_semantic_encode`), exact Float32Array cosine loop.
// Online semantic rerank (optional, cached): OpenRouter System One (`liquid/d1.2`) with Position-Aware Blending.
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  clamp01,
  compileGlobPattern,
  DOCS_ENGINE_FORMAT,
  DOCS_FILE_EXT_RE,
  DOCS_NOISE_STOPWORDS,
  DOCS_PREAMBLE_SELECTOR,
  DOCS_STOP_WORDS,
  extractFrontmatterSourceUrl,
  formatCanonicalDocsReadSelector,
  isIndexableDocPath,
  isMarkdownDocPath,
  isPathInside,
  isWebCacheScope,
  sha256Hex,
} from "./docs-primitives.ts";
import { externalProjectStateDir } from "./navigation-config.ts";
import { analysisSemanticModelDirectory, callPiNav, type PiNavCaller } from "./pi-nav-native.ts";
import {
  callSystemOne,
  DEFAULT_S1_ENDPOINT,
  DEFAULT_S1_MODEL,
  DEFAULT_S1_TIMEOUT_MS,
  parseS1Authority,
  parseS1Noul,
  resolveS1Endpoint,
  resolveS1Model,
  S1_AUTHORITY_CHOICES,
  S1_AUTHORITY_SET,
  S1_MAX_RERANK_CANDIDATES,
  type S1AuthorityChoice,
} from "./s1-client.ts";

export {
  compileGlobPattern,
  DEFAULT_S1_ENDPOINT,
  DEFAULT_S1_MODEL,
  DEFAULT_S1_TIMEOUT_MS,
  DOCS_ENGINE_FORMAT,
  DOCS_FILE_EXT_RE,
  DOCS_PREAMBLE_SELECTOR,
  extractFrontmatterSourceUrl,
  formatCanonicalDocsReadSelector,
  isIndexableDocPath,
  isMarkdownDocPath,
  isPathInside,
  isWebCacheScope,
  resolveS1Endpoint,
  resolveS1Model,
  S1_AUTHORITY_CHOICES,
  S1_MAX_RERANK_CANDIDATES,
  sha256Hex,
  type S1AuthorityChoice,
};

export const PI_NAV_SEMANTIC_ENCODE_MAX_BATCH = 16;
export const PI_NAV_SEMANTIC_ENCODE_MAX_INPUT_BYTES = 60 * 1024;
export const RRF_K = 60;

export type DocOrigin = "workspace" | "web_cache";

export interface WebCacheSidecarMeta {
  sourceUrl?: string;
  fetchedAt?: string;
  title?: string;
}

/** Check whether a workspace-relative or absolute path lies under `.cache/web/`. */
export function isWebCacheDocPath(docPath: string): boolean {
  const normalized = String(docPath ?? "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  return normalized === ".cache/web"
    || normalized.startsWith(".cache/web/")
    || normalized.includes("/.cache/web/")
    || normalized.endsWith("/.cache/web");
}

/** Read optional `.meta.json` sidecar written alongside cached `.cache/web/` pages. */
export function readWebCacheSidecarMeta(absFilePath: string): WebCacheSidecarMeta | undefined {
  const candidates = [
    `${absFilePath}.meta.json`,
    absFilePath.replace(/\.[^/.]+$/, ".meta.json"),
  ];
  for (const metaPath of candidates) {
    if (!existsSync(metaPath)) continue;
    try {
      const raw = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const str = (v: unknown) => typeof v === "string" && v.trim() ? v.trim() : undefined;
      const sourceUrl = str(raw.url) ?? str(raw.source_url) ?? str(raw.sourceUrl) ?? str(raw.canonical_url) ?? str(raw.canonicalUrl);
      const fetchedAt = str(raw.fetchedAt) ?? str(raw.fetched_at) ?? str(raw.updated) ?? str(raw.created);
      const title = str(raw.title);
      if (sourceUrl || fetchedAt || title) return { ...(sourceUrl ? { sourceUrl } : {}), ...(fetchedAt ? { fetchedAt } : {}), ...(title ? { title } : {}) };
    } catch {
      // Ignore malformed sidecars
    }
  }
  return undefined;
}

/** Format mandatory provenance badge `[untrusted web · <domain-or-url>]` for `.cache/web/` hits. */
export function formatUntrustedWebBadge(sourceUrl?: string, docPath?: string): string {
  const rawUrl = typeof sourceUrl === "string" ? sourceUrl.trim() : "";
  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.host) return `[untrusted web · ${parsed.host}]`;
    } catch {
      return `[untrusted web · ${rawUrl.slice(0, 80)}]`;
    }
  }
  const normPath = String(docPath ?? "").replace(/\\/g, "/");
  const match = /(?:^|\/)\.cache\/web\/([^/]+)\//.exec(normPath);
  if (match?.[1] && match[1] !== "docs") {
    return `[untrusted web · ${match[1]}]`;
  }
  return "[untrusted web · .cache/web]";
}
export interface DocsStatement {
  run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint };
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
}

export interface DocsDatabase {
  readonly path: string;
  readonly readonly: boolean;
  exec(sql: string): void;
  prepare(sql: string): DocsStatement;
  transaction<T extends (...args: any[]) => any>(fn: T): T;
  close(): void;
}

function toPlainRow(row: unknown): Record<string, unknown> | undefined {
  if (!row || typeof row !== "object") return undefined;
  return { ...(row as Record<string, unknown>) };
}

function isPromiseLike(value: unknown): boolean {
  return value !== null && (typeof value === "object" || typeof value === "function") && typeof (value as { then?: unknown }).then === "function";
}

function isLegacyDocsSchema(raw: DatabaseSync): boolean {
  const rows = raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name?: unknown }>;
  return rows.length > 0 && !rows.some(row => row?.name === "docs_meta");
}

function unlinkSqliteFiles(dbPath: string): void {
  for (const candidate of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try { rmSync(candidate, { force: true }); } catch {}
  }
}

/** Return true when an existing on-disk SQLite DB has a legacy V2/incompatible schema lacking `docs_meta`. */
export function hasLegacyDocsSchema(dbPath: string): boolean {
  if (dbPath === ":memory:" || !existsSync(dbPath)) return false;
  let raw: DatabaseSync | undefined;
  try {
    raw = new DatabaseSync(dbPath, { readOnly: true, timeout: 1_000 });
    return isLegacyDocsSchema(raw);
  } catch {
    return true;
  } finally {
    try { raw?.close(); } catch {}
  }
}

/** Open a Node built-in `node:sqlite` database with busy_timeout, plain rows, and nested-savepoint transactions. */
export function openDocsDatabase(dbPath: string, options: { readonly?: boolean; timeoutMs?: number } = {}): DocsDatabase {
  const readonly = Boolean(options.readonly);
  const timeoutMs = Math.max(0, Math.floor(options.timeoutMs ?? 5_000));
  if (readonly && dbPath !== ":memory:" && !existsSync(dbPath)) {
    throw new Error(`Unable to open read-only SQLite database; file does not exist: ${dbPath}`);
  }
  if (!readonly && dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  let raw: DatabaseSync;
  if (!readonly && dbPath !== ":memory:" && existsSync(dbPath)) {
    try {
      raw = new DatabaseSync(dbPath, { readOnly: false, timeout: timeoutMs });
      if (isLegacyDocsSchema(raw)) {
        raw.close();
        unlinkSqliteFiles(dbPath);
        raw = new DatabaseSync(dbPath, { readOnly: false, timeout: timeoutMs });
      }
    } catch {
      unlinkSqliteFiles(dbPath);
      raw = new DatabaseSync(dbPath, { readOnly: false, timeout: timeoutMs });
    }
  } else {
    raw = new DatabaseSync(dbPath, { readOnly: readonly, timeout: timeoutMs });
  }
  raw.exec(`PRAGMA busy_timeout = ${timeoutMs}`);
  if (!readonly && dbPath !== ":memory:") {
    try { raw.exec("PRAGMA journal_mode = WAL"); } catch { /* ignore if read-only fs */ }
  }

  let savepointCounter = 0;
  let trackedDepth = 0;

  const isInTransaction = (): boolean => {
    const nativeFlag = (raw as unknown as { isTransaction?: boolean }).isTransaction;
    if (typeof nativeFlag === "boolean") return nativeFlag;
    return trackedDepth > 0;
  };

  return {
    path: dbPath,
    readonly,
    exec(sql: string) {
      raw.exec(sql);
    },
    prepare(sql: string): DocsStatement {
      const stmt = raw.prepare(sql);
      return {
        run(...params: unknown[]) {
          const info = stmt.run(...(params as any[]));
          return { changes: Number(info.changes), lastInsertRowid: info.lastInsertRowid };
        },
        get(...params: unknown[]) {
          return toPlainRow(stmt.get(...(params as any[])));
        },
        all(...params: unknown[]) {
          return (stmt.all(...(params as any[])) as unknown[]).map(row => toPlainRow(row)!).filter(Boolean);
        },
      };
    },
    transaction<T extends (...args: any[]) => any>(fn: T): T {
      const wrapped = function (this: unknown, ...args: unknown[]) {
        const nested = isInTransaction();
        const sp = nested ? `sp_docs_${++savepointCounter}` : undefined;
        if (nested) raw.exec(`SAVEPOINT ${sp}`);
        else raw.exec("BEGIN");
        trackedDepth++;
        try {
          const result = fn.apply(this, args);
          if (isPromiseLike(result)) {
            if (nested) {
              try { raw.exec(`ROLLBACK TO ${sp}; RELEASE ${sp}`); } catch {}
            } else if (isInTransaction()) {
              try { raw.exec("ROLLBACK"); } catch {}
            }
            throw new TypeError("Transaction function cannot return a promise");
          }
          if (nested) raw.exec(`RELEASE ${sp}`);
          else if (isInTransaction()) raw.exec("COMMIT");
          return result;
        } catch (error) {
          if (nested) {
            if (isInTransaction()) {
              try { raw.exec(`ROLLBACK TO ${sp}; RELEASE ${sp}`); } catch {}
            }
          } else if (isInTransaction()) {
            try { raw.exec("ROLLBACK"); } catch {}
          }
          throw error;
        } finally {
          trackedDepth = Math.max(0, trackedDepth - 1);
        }
      };
      return wrapped as T;
    },
    close() {
      raw.close();
    },
  };
}

export function ensureDocsSchema(db: DocsDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS docs_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS docs_files (
      path TEXT PRIMARY KEY,
      source_hash TEXT NOT NULL,
      size INTEGER NOT NULL,
      mtime_ms REAL NOT NULL,
      refreshed_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS docs_sections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      virtual_path TEXT NOT NULL UNIQUE,
      doc_path TEXT NOT NULL,
      selector TEXT NOT NULL,
      title TEXT NOT NULL,
      hierarchy TEXT NOT NULL,
      level INTEGER NOT NULL,
      parent TEXT,
      start_line INTEGER NOT NULL,
      end_line INTEGER NOT NULL,
      source_hash TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      authority_role TEXT NOT NULL,
      source_url TEXT,
      origin TEXT NOT NULL DEFAULT 'workspace',
      fetched_at TEXT,
      body TEXT NOT NULL,
      retrieval_text TEXT NOT NULL,
      embedding BLOB,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_docs_sections_doc_path ON docs_sections(doc_path);
    CREATE VIRTUAL TABLE IF NOT EXISTS fts_sections USING fts5(
      title,
      hierarchy,
      body,
      content='docs_sections',
      content_rowid='id',
      tokenize='porter unicode61'
    );
    CREATE TRIGGER IF NOT EXISTS docs_sections_ai AFTER INSERT ON docs_sections BEGIN
      INSERT INTO fts_sections(rowid, title, hierarchy, body) VALUES (new.id, new.title, new.hierarchy, new.body);
    END;
    CREATE TRIGGER IF NOT EXISTS docs_sections_ad AFTER DELETE ON docs_sections BEGIN
      INSERT INTO fts_sections(fts_sections, rowid, title, hierarchy, body) VALUES ('delete', old.id, old.title, old.hierarchy, old.body);
    END;
    CREATE TRIGGER IF NOT EXISTS docs_sections_au AFTER UPDATE OF title, hierarchy, body ON docs_sections BEGIN
      INSERT INTO fts_sections(fts_sections, rowid, title, hierarchy, body) VALUES ('delete', old.id, old.title, old.hierarchy, old.body);
      INSERT INTO fts_sections(rowid, title, hierarchy, body) VALUES (new.id, new.title, new.hierarchy, new.body);
    END;
    CREATE TABLE IF NOT EXISTS s1_cache (
      cache_key TEXT PRIMARY KEY,
      relevant REAL NOT NULL,
      authority TEXT NOT NULL,
      negation REAL NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  const cols = new Set(db.prepare("PRAGMA table_info(docs_sections)").all().map(r => String(r.name)));
  if (!cols.has("origin")) db.exec("ALTER TABLE docs_sections ADD COLUMN origin TEXT NOT NULL DEFAULT 'workspace';");
  if (!cols.has("fetched_at")) db.exec("ALTER TABLE docs_sections ADD COLUMN fetched_at TEXT;");
}

export function getDocsMeta(db: DocsDatabase, key: string): string | undefined {
  const row = db.prepare("SELECT value FROM docs_meta WHERE key = ?").get(key);
  return typeof row?.value === "string" ? row.value : undefined;
}

export function setDocsMeta(db: DocsDatabase, key: string, value: string): void {
  db.prepare("INSERT INTO docs_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}

export function deleteDocsMeta(db: DocsDatabase, key: string): void {
  db.prepare("DELETE FROM docs_meta WHERE key = ?").run(key);
}

export function defaultDocsCacheDbPath(projectRoot: string, repo: string, env: Record<string, string | undefined> = process.env): string {
  const stateDir = externalProjectStateDir(projectRoot, env);
  const normalizedRepo = String(repo ?? "").trim();
  if (!normalizedRepo || normalizedRepo.startsWith("local/")) {
    return join(stateDir, "docs.sqlite");
  }
  return join(stateDir, `docs-${sha256Hex(normalizedRepo).slice(0, 12)}.sqlite`);
}

/** Split CamelCase, snake_case, and kebab-case identifiers into searchable lowercase sub-tokens. */
export function expandIdentifierTokens(text: string): string[] {
  const raw = text.match(/[\p{L}\p{N}_-]+/gu) ?? [];
  const out: string[] = [];
  for (const token of raw) {
    const lower = token.toLowerCase();
    if (lower.length > 1) out.push(lower);
    const camelSplit = token
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
      .replace(/[_-]+/g, " ")
      .toLowerCase()
      .split(/\s+/)
      .filter(part => part.length > 1);
    for (const part of camelSplit) {
      if (part !== lower) out.push(part);
    }
  }
  return [...new Set(out)];
}

/** Build a safe FTS5 MATCH query string (quoting tokens so punctuation never causes syntax errors). */
export function buildSafeFtsMatch(terms: string[], operator: "AND" | "OR" = "AND"): string | undefined {
  const clean = [...new Set(terms.map(t => t.replace(/[^\p{L}\p{N}_-]/gu, "").trim()).filter(t => t.length > 1))];
  if (!clean.length) return undefined;
  return clean.map(term => `"${term.replace(/"/g, "\"\"")}"`).join(` ${operator} `);
}

export interface LexicalSubQuery {
  match: string;
  weight: number;
  isPrimary: boolean;
}

/** Build primary + CamelCase-expanded + natural-question relaxed FTS5 sub-queries. */
export function buildLexicalSubQueries(query: string, pathHints: string[] = []): LexicalSubQuery[] {
  const queries: LexicalSubQuery[] = [];
  const seen = new Set<string>();
  const add = (terms: string[], operator: "AND" | "OR", weight: number, isPrimary = false) => {
    const match = buildSafeFtsMatch(terms, operator);
    if (!match || seen.has(match)) return;
    seen.add(match);
    queries.push({ match, weight, isPrimary });
  };

  const rawTokens = (query.match(/[\p{L}\p{N}][\p{L}\p{N}_-]*/gu) ?? []).map(t => t.toLowerCase()).filter(t => t.length > 1);
  const contentTerms = [...new Set(rawTokens.filter(t => t.length > 2 && !DOCS_STOP_WORDS.has(t)))];
  const expanded = expandIdentifierTokens(query).filter(t => t.length > 2 && !DOCS_STOP_WORDS.has(t));

  if (contentTerms.length > 0) add(contentTerms, "AND", 2.0, true);
  else if (rawTokens.length > 0) add(rawTokens, "AND", 2.0, true);

  if (expanded.length > contentTerms.length) {
    add(expanded.slice(0, 8), "AND", 1.25, false);
  }

  const limited = contentTerms.slice(0, 6);
  if (limited.length >= 4) {
    let addedCombos = 0;
    for (let i = 0; i < limited.length && addedCombos < 8; i++) {
      for (let j = i + 1; j < limited.length && addedCombos < 8; j++) {
        for (let k = j + 1; k < limited.length && addedCombos < 8; k++) {
          add([limited[i]!, limited[j]!, limited[k]!], "AND", 1.0, false);
          addedCombos++;
        }
      }
    }
  }

  const orTerms = (expanded.length ? expanded : rawTokens).slice(0, 10);
  if (orTerms.length >= 2) {
    add(orTerms, "OR", 0.75, false);
  }

  for (const hint of pathHints.slice(0, 2)) {
    const hintTerms = String(hint).toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}_-]*/gu) ?? [];
    if (hintTerms.length > 1) add(hintTerms, "AND", 0.6, false);
  }

  return queries;
}

/** Robertson-style per-field identifier/CamelCase boost over title (3.5), hierarchy (1.5), and body (1.0). */
export function identifierFieldBoost(query: string, title: string, hierarchy: string, body: string): number {
  const queryIdents = (query.match(/[A-Za-z][A-Za-z0-9]*(?:[A-Z][a-z0-9]+|[_-][A-Za-z0-9]+)+/g) ?? []).map(s => s.toLowerCase());
  const expandedTerms = expandIdentifierTokens(query).filter(t => t.length > 2 && !DOCS_STOP_WORDS.has(t));
  if (!queryIdents.length && !expandedTerms.length) return 0;

  const titleLower = title.toLowerCase();
  const hierLower = hierarchy.toLowerCase();
  const bodyLower = body.toLowerCase();
  let boost = 0;

  for (const ident of queryIdents) {
    if (titleLower.includes(ident)) boost += 0.35;
    else if (hierLower.includes(ident)) boost += 0.18;
    else if (bodyLower.includes(ident)) boost += 0.12;
  }

  if (expandedTerms.length > 0) {
    let titleHits = 0;
    let hierHits = 0;
    for (const term of expandedTerms) {
      if (titleLower.includes(term)) titleHits++;
      else if (hierLower.includes(term)) hierHits++;
    }
    const coverage = (titleHits * 3.5 + hierHits * 1.5) / (expandedTerms.length * 3.5);
    boost += Math.min(0.25, coverage * 0.25);
  }

  return Math.min(0.6, boost);
}

/** Encode float array as little-endian Float32Array Buffer for SQLite BLOB storage. */
export function encodeVectorBlob(vector: ArrayLike<number>): Buffer {
  const f32 = new Float32Array(vector.length);
  for (let i = 0; i < vector.length; i++) f32[i] = Number(vector[i]);
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

/** Decode SQLite BLOB into a Float32Array view (copying only if unaligned). */
export function decodeVectorBlob(blob: unknown): Float32Array | undefined {
  if (!(blob instanceof Uint8Array) || blob.byteLength < 4 || blob.byteLength % 4 !== 0) return undefined;
  if (blob.byteOffset % 4 === 0) {
    return new Float32Array(blob.buffer, blob.byteOffset, blob.byteLength / 4);
  }
  const copy = new Uint8Array(blob.byteLength);
  copy.set(blob);
  return new Float32Array(copy.buffer);
}

/** Exact cosine similarity over Float32Arrays (unit vectors reduce to dot product). */
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA <= 0 || normB <= 0) return 0;
  return dot / Math.sqrt(normA * normB);
}

export interface RankedListInput {
  weight: number;
  items: Array<{ id: number; rawScore: number }>;
}

/** Position-Aware RRF fusion (k = 60, original query 2x weight, #1 +0.05 bonus, #2–3 +0.02 bonus). */
export function computePositionAwareRrf(lists: RankedListInput[]): Map<number, number> {
  const scores = new Map<number, number>();
  for (const list of lists) {
    for (let i = 0; i < list.items.length; i++) {
      const rank = i + 1;
      const item = list.items[i]!;
      let contribution = list.weight / (RRF_K + rank);
      if (rank === 1) contribution += 0.05;
      else if (rank <= 3) contribution += 0.02;
      scores.set(item.id, (scores.get(item.id) ?? 0) + contribution);
    }
  }
  return scores;
}

/** Position-Aware Blending between normalized RRF score and System One relevance score. */
export function positionAwareBlend(rank1Based: number, rrfNorm: number, s1Score: number): number {
  if (rank1Based <= 3) return 0.75 * rrfNorm + 0.25 * s1Score;
  if (rank1Based <= 10) return 0.60 * rrfNorm + 0.40 * s1Score;
  return 0.40 * rrfNorm + 0.60 * s1Score;
}
export const blendPositionAwareRrf = positionAwareBlend;

/** Check if local pi-nav `model2vec` semantic model assets are present on disk. */
export function localSemanticModelDirectory(): string | undefined {
  const dir = analysisSemanticModelDirectory();
  if (["config.json", "tokenizer.json", "model.safetensors"].every(name => existsSync(join(dir, name)))) {
    return dir;
  }
  return undefined;
}

/** UTF-8-safe byte truncation on character boundary so native `pi_nav_semantic_encode` never sees >64 KiB inputs. */
export function truncateUtf8Bytes(text: string, maxBytes: number): string {
  const value = String(text ?? "");
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  const buf = Buffer.from(value, "utf8");
  let end = Math.max(0, Math.min(maxBytes, buf.length));
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf8");
}

/** Encode texts via `pi-nav` `pi_nav_semantic_encode` in <=16-item batches (<=60 KiB/input), gracefully returning undefined if unavailable. */
export async function encodeLocalPiNavVectors(
  root: string,
  texts: string[],
  callNative: PiNavCaller = callPiNav,
  signal?: AbortSignal,
  modelDirectory = localSemanticModelDirectory(),
): Promise<Float32Array[] | undefined> {
  if (!modelDirectory || texts.length === 0) return undefined;
  const decoded: Float32Array[] = [];
  try {
    for (let offset = 0; offset < texts.length; offset += PI_NAV_SEMANTIC_ENCODE_MAX_BATCH) {
      signal?.throwIfAborted();
      const batch = texts
        .slice(offset, offset + PI_NAV_SEMANTIC_ENCODE_MAX_BATCH)
        .map(item => truncateUtf8Bytes(String(item ?? ""), PI_NAV_SEMANTIC_ENCODE_MAX_INPUT_BYTES));
      const output = await callNative({
        root,
        operation: "pi_nav_semantic_encode",
        args: { modelDirectory, texts: batch },
        timeoutMs: 15_000,
        signal,
      });
      const vectors = output?.structured?.data?.vectors;
      if (!Array.isArray(vectors) || vectors.length !== batch.length) return undefined;
      for (const vec of vectors) {
        if (!Array.isArray(vec) || vec.length === 0) return undefined;
        const f32 = new Float32Array(vec.length);
        for (let i = 0; i < vec.length; i++) {
          const n = Number(vec[i]);
          if (!Number.isFinite(n)) return undefined;
          f32[i] = n;
        }
        decoded.push(f32);
      }
    }
    return decoded;
  } catch (error) {
    if (signal?.aborted) throw error;
    return undefined;
  }
}

export interface S1RerankCandidate {
  id: number;
  docPath: string;
  title: string;
  hierarchy: string;
  contentHash: string;
  snippet: string;
}

export interface S1RerankScore {
  relevant: number;
  authority: S1AuthorityChoice;
  negation: number;
  fromCache: boolean;
}

export interface S1RerankOutput {
  scores: Map<number, S1RerankScore>;
  newCacheRows: Array<{ cacheKey: string; relevant: number; authority: S1AuthorityChoice; negation: number; updatedAt: number }>;
  httpCalls: number;
  cacheHits: number;
  fallbackUsed?: "potion_cosine" | "lexical_authority";
  error?: string;
}

function inferFallbackAuthority(candidate: S1RerankCandidate): S1AuthorityChoice {
  const p = candidate.docPath.toLowerCase();
  const text = `${candidate.title} ${candidate.snippet}`.toLowerCase();
  if (/(?:^|\/)(?:deprecated|retired|obsolete)\b/.test(p) || /\b(?:deprecated|retired|superseded\s+by)\b/.test(text.slice(0, 260))) {
    return "deprecated";
  }
  if (/(?:^|\/)(?:plans?|roadmap|historical|archive|archived|proposals?)\//.test(p)) {
    return "historical_plan";
  }
  if (/(?:^|\/)(?:fixtures?|examples?|samples?)\//.test(p)) {
    return "example_only";
  }
  return "current_normative";
}

function vectorCosine01(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA <= 0 || normB <= 0) return 0;
  const raw = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  return clamp01((raw + 1) / 2);
}

/**
 * Resilient local fallback when System One HTTP fails (402 credits, offline, missing key, timeout):
 * 1. Tries `pi-nav` `potion-code-16M-v2` semantic cosine scoring via `encodeLocalPiNavVectors`.
 * 2. Falls back deterministically to lexical term overlap + path authority scoring.
 * Never throws!
 */
export async function scoreCandidatesWithLocalFallback(args: {
  query: string;
  candidates: S1RerankCandidate[];
  root?: string;
  signal?: AbortSignal;
  callNative?: PiNavCaller;
}): Promise<{ scores: Map<number, S1RerankScore>; method: "potion_cosine" | "lexical_authority" }> {
  const scores = new Map<number, S1RerankScore>();
  if (args.candidates.length === 0) return { scores, method: "lexical_authority" };

  // 1. Try local pi-nav potion-code-16M-v2 semantic cosine scoring if model assets exist
  if (localSemanticModelDirectory() && !args.signal?.aborted) {
    try {
      const inputs = [
        args.query,
        ...args.candidates.map(c => `${c.title}\n${c.hierarchy}\n${c.snippet.slice(0, 600)}`),
      ];
      const vecs = await encodeLocalPiNavVectors(
        args.root ?? process.cwd(),
        inputs,
        args.callNative ?? callPiNav,
        args.signal,
      );
      if (vecs && vecs.length === inputs.length) {
        const qVec = vecs[0]!;
        for (let i = 0; i < args.candidates.length; i++) {
          const c = args.candidates[i]!;
          const sim = vectorCosine01(qVec, vecs[i + 1]!);
          scores.set(c.id, {
            relevant: clamp01(sim),
            authority: inferFallbackAuthority(c),
            negation: 0,
            fromCache: false,
          });
        }
        return { scores, method: "potion_cosine" };
      }
    } catch {
      // Fall through to deterministic lexical+authority scoring.
    }
  }

  // 2. Deterministic lexical + authority scoring fallback (zero network, zero model dependency)
  const qTokens = [...new Set(
    args.query
      .toLowerCase()
      .replace(/[^a-z0-9_./-]+/g, " ")
      .split(/\s+/)
      .filter(t => t.length >= 2 && !DOCS_STOP_WORDS.has(t)),
  )];
  for (const c of args.candidates) {
    const titleLower = `${c.title} ${c.hierarchy}`.toLowerCase();
    const bodyLower = c.snippet.toLowerCase();
    let matched = 0;
    let titleMatched = 0;
    for (const tok of qTokens) {
      if (titleLower.includes(tok)) {
        matched++;
        titleMatched++;
      } else if (bodyLower.includes(tok)) {
        matched++;
      }
    }
    const coverage = qTokens.length > 0 ? matched / qTokens.length : 0.3;
    const titleBonus = qTokens.length > 0 ? (titleMatched / qTokens.length) * 0.25 : 0;
    const authority = inferFallbackAuthority(c);
    const authBoost = authority === "current_normative" ? 0.1 : authority === "deprecated" ? -0.1 : 0;
    const relevant = clamp01(0.2 + coverage * 0.65 + titleBonus + authBoost);
    scores.set(c.id, {
      relevant,
      authority,
      negation: 0,
      fromCache: false,
    });
  }
  return { scores, method: "lexical_authority" };
}
export function s1RerankCacheKey(
  model: string,
  query: string,
  contentHash: string,
  endpoint: string = resolveS1Endpoint(),
): string {
  const normQuery = query.trim().toLowerCase().replace(/\s+/g, " ");
  return sha256Hex(`${endpoint}\0${model}\0${normQuery}\0${contentHash}`);
}

/** Rerank up to S1_MAX_RERANK_CANDIDATES top RRF candidates using SQLite `s1_cache` + 1 shared-state System One call. */
export async function rerankCandidatesWithSystemOne(args: {
  db: DocsDatabase;
  query: string;
  candidates: S1RerankCandidate[];
  apiKey: string;
  model?: string;
  endpoint?: string;
  root?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  callNative?: PiNavCaller;
}): Promise<S1RerankOutput> {
  const model = resolveS1Model(args.model);
  const endpoint = resolveS1Endpoint(args.endpoint);
  const top = args.candidates.slice(0, S1_MAX_RERANK_CANDIDATES);

  const scores = new Map<number, S1RerankScore>();
  const uncached: Array<{ candidate: S1RerankCandidate; cacheKey: string }> = [];
  let cacheHits = 0;

  const lookupStmt = args.db.prepare("SELECT relevant, authority, negation FROM s1_cache WHERE cache_key = ?");
  for (const candidate of top) {
    const cacheKey = s1RerankCacheKey(model, args.query, candidate.contentHash, endpoint);
    const cached = lookupStmt.get(cacheKey);
    if (cached && typeof cached.relevant === "number" && typeof cached.authority === "string") {
      scores.set(candidate.id, {
        relevant: clamp01(cached.relevant),
        authority: S1_AUTHORITY_SET.has(cached.authority) ? (cached.authority as S1AuthorityChoice) : "current_normative",
        negation: clamp01(Number(cached.negation ?? 0)),
        fromCache: true,
      });
      cacheHits++;
    } else {
      uncached.push({ candidate, cacheKey });
    }
  }

  if (uncached.length === 0) {
    return { scores, newCacheRows: [], httpCalls: 0, cacheHits };
  }

  const stateCandidates: Record<string, { path: string; title: string; hierarchy: string; excerpt: string }> = {};
  const questions: Record<string, unknown> = {};

  for (let i = 0; i < uncached.length; i++) {
    const c = uncached[i]!.candidate;
    const key = `c${i}`;
    stateCandidates[key] = {
      path: c.docPath,
      title: c.title,
      hierarchy: c.hierarchy,
      excerpt: c.snippet.slice(0, 600),
    };
    questions[`r${i}`] = {
      type: "noul",
      instructions: `Does \`candidates.${key}\` directly answer or provide relevant documentation for \`query\`?`,
      criteria: {
        true: "Directly answers or explains the concept, config, or behavior asked in query",
        false: "Unrelated or only incidentally mentions a shared word",
      },
    };
    questions[`a${i}`] = {
      type: "choice",
      instructions: `What authority status best describes \`candidates.${key}\`?`,
      criteria: {
        current_normative: "Current authoritative specification, reference, or active contributor guide",
        historical_plan: "Historical roadmap, migration plan, or superseded design note",
        deprecated: "Explicitly deprecated or retired mechanism",
        example_only: "Toy example, fixture, or illustrative snippet without normative authority",
      },
    };
    questions[`n${i}`] = {
      type: "noul",
      instructions: `Does \`candidates.${key}\` explicitly negate, prohibit, or state the opposite of \`query\`?`,
      criteria: {
        true: "Explicitly forbids, contradicts, or negates the premise",
        false: "Does not negate the premise",
      },
    };
  }

  const res = await callSystemOne({
    apiKey: args.apiKey,
    model,
    endpoint,
    timeoutMs: args.timeoutMs ?? DEFAULT_S1_TIMEOUT_MS,
    signal: args.signal,
    fetchImpl: args.fetchImpl,
    state: { query: args.query, candidates: stateCandidates },
    questions,
  });
  if (!res.ok) {
    const fallback = await scoreCandidatesWithLocalFallback({
      query: args.query,
      candidates: uncached.map(u => u.candidate),
      root: args.root,
      signal: args.signal,
      callNative: args.callNative,
    });
    for (const [id, score] of fallback.scores) {
      scores.set(id, score);
    }
    return {
      scores,
      newCacheRows: [],
      httpCalls: args.apiKey?.trim() ? 1 : 0,
      cacheHits,
      fallbackUsed: fallback.method,
      error: res.error,
    };
  }
  const now = Date.now();
  const newCacheRows: S1RerankOutput["newCacheRows"] = [];
  for (let i = 0; i < uncached.length; i++) {
    const { candidate, cacheKey } = uncached[i]!;
    const rel = parseS1Noul(res.answers[`r${i}`]);
    if (rel === undefined) continue;
    const authority = parseS1Authority(res.answers[`a${i}`]);
    const negation = parseS1Noul(res.answers[`n${i}`]) ?? 0;
    scores.set(candidate.id, { relevant: rel, authority, negation, fromCache: false });
    newCacheRows.push({ cacheKey, relevant: rel, authority, negation, updatedAt: now });
  }
  return { scores, newCacheRows, httpCalls: 1, cacheHits };
}

/** Persist newly computed System One rerank scores into `s1_cache` (best-effort; never throws on read-only FS). */
export function persistS1CacheRows(dbPath: string, rows: S1RerankOutput["newCacheRows"]): void {
  if (rows.length === 0 || dbPath === ":memory:") return;
  let writer: DocsDatabase | undefined;
  try {
    writer = openDocsDatabase(dbPath, { readonly: false, timeoutMs: 2_000 });
    const stmt = writer.prepare(
      "INSERT INTO s1_cache(cache_key, relevant, authority, negation, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(cache_key) DO UPDATE SET relevant = excluded.relevant, authority = excluded.authority, negation = excluded.negation, updated_at = excluded.updated_at",
    );
    const writeAll = writer.transaction(() => {
      for (const row of rows) {
        stmt.run(row.cacheKey, row.relevant, row.authority, row.negation, row.updatedAt);
      }
    });
    writeAll();
  } catch {
    // Non-fatal: search results remain valid even if the cache directory is read-only.
  } finally {
    try { writer?.close(); } catch {}
  }
}

/** Extract a clean, badge-skipping, Unicode-safe 3–4 line inline excerpt centered on the best matching line. */
export function extractBestSnippet(rawBody: string, query: string, maxChars = 360, maxLines = 4): string {
  const body = String(rawBody ?? "")
    .replace(/^File:[^\n]*\nAuthority role:[^\n]*\nSection:[^\n]*\n+/i, "")
    .replace(/^(?:<!--\s*\r?\n)?---\r?\n[\s\S]*?\r?\n---(?:\r?\n\s*-->)?\s*/, "")
    .replace(/^#{1,6}\s+[^\n]+\n+/, "")
    .trim();
  if (!body) return "";
  const lines = body.split(/\r?\n/);
  const terms = expandIdentifierTokens(query).filter(t => t.length > 2 && !DOCS_STOP_WORDS.has(t));
  const entries: Array<{ idx: number; text: string; score: number }> = [];
  let bestPos = 0;
  let bestScore = -1;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    const isBadge = /^\[!\[.*\]\(.*\)\]\(.*\)$/.test(trimmed) || /^!\[.*\]\(.*\)$/.test(trimmed);
    if (isBadge) continue;
    const lower = trimmed.toLowerCase();
    let hits = 0;
    for (const term of terms) {
      if (lower.includes(term)) hits++;
    }
    const score = hits * 10;
    const pos = entries.length;
    entries.push({ idx: i, text: trimmed, score });
    if (score > bestScore) {
      bestScore = score;
      bestPos = pos;
    }
  }
  if (entries.length === 0) return "";
  const lineBudget = Math.max(1, Math.min(4, maxLines));
  let startPos = bestPos;
  if (bestPos > 0 && bestScore > 0 && entries[bestPos]!.idx - entries[bestPos - 1]!.idx <= 2) {
    startPos = bestPos - 1;
  }
  const picked: string[] = [];
  let totalChars = 0;
  for (let pos = startPos; pos < entries.length && picked.length < lineBudget; pos++) {
    const clean = entries[pos]!.text.replace(/\s+/g, " ").trim();
    if (!clean) continue;
    const sep = picked.length > 0 ? 1 : 0;
    if (totalChars + sep + clean.length <= maxChars) {
      picked.push(clean);
      totalChars += sep + clean.length;
    } else {
      const remaining = maxChars - totalChars - sep;
      if (picked.length === 0) {
        picked.push(Array.from(clean).slice(0, maxChars).join(""));
      } else if (remaining >= 24) {
        picked.push(`${Array.from(clean).slice(0, remaining - 1).join("").trimEnd()}…`);
      }
      break;
    }
  }
  return picked.join("\n");
}

function extractDocsLexicalQueryTokens(query: string): string[] {
  const trimmed = String(query ?? "").trim();
  if (!trimmed) return [];
  if (!/\s/.test(trimmed)) {
    const cleaned = trimmed.replace(/^[`'"()[\]{}]+|[`'"()[\]{}.,;:!?]+$/g, "").toLowerCase();
    return cleaned.length >= 2 ? [cleaned] : [];
  }
  const out: string[] = [];
  for (const part of trimmed.toLowerCase().split(/[^a-z0-9_./-]+/)) {
    const tok = part.replace(/^[._/-]+|[._/-]+$/g, "");
    if (tok.length < 3 || DOCS_NOISE_STOPWORDS.has(tok)) continue;
    if (!out.includes(tok)) out.push(tok);
  }
  return out;
}

/**
 * Drop sub-threshold zero-lexical-overlap noise tail hits from docs_search results.
 * - Keeps any hit with lexical/FTS overlap or `final_score >= 0.38`.
 * - When nothing clears `0.38` / lexical overlap, drops `< 0.36` pure noise and caps borderline `0.36..0.379` leads to top 5.
 */
export function filterDocsNoiseTail<T = any>(query: string, items: T[]): T[] {
  if (!Array.isArray(items) || items.length === 0) return [];
  const queryTokens = extractDocsLexicalQueryTokens(query);
  const strong: T[] = [];
  const borderline: T[] = [];

  for (const item of items) {
    const rec = item as any;
    const qmd = rec?.project_navigation?.qmd;
    const rawScore = qmd?.final_score ?? rec?._score ?? rec?.finalScore ?? rec?.score;
    const score = typeof rawScore === "number" ? rawScore : Number(rawScore);
    const ftsScores = qmd?.explain?.ftsScores;
    const hasFts = Array.isArray(ftsScores) && ftsScores.length > 0;
    const haystack = `${rec?.doc_path ?? rec?.path ?? ""} ${rec?.title ?? rec?.label ?? ""} ${qmd?.snippet ?? rec?.snippet ?? ""}`.toLowerCase();
    const hasLexicalOverlap = hasFts || (queryTokens.length > 0 && queryTokens.some(tok => haystack.includes(tok)));

    if (hasLexicalOverlap || !Number.isFinite(score) || score >= 0.38) {
      strong.push(item);
    } else if (score >= 0.36) {
      borderline.push(item);
    }
  }

  if (strong.length > 0) return strong;
  return borderline.slice(0, 5);
}

export function fallbackDocTitle(docPath: string): string {
  return basename(docPath);
}
