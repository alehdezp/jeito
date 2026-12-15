// Owned documentation search facade (PINNED entry point) keeping 100% signature compatibility
// for callers (`docs-search.ts`, `grep.ts`, `qmd-docs-refresh.ts`, `navigation-freshen.mjs`)
// while running on `docs-engine.ts` (`node:sqlite` FTS5 + `pi-nav` model2vec + Position-Aware RRF
// + optional cached OpenRouter System One `liquid/d1.2`) and policy-gated dirty working-tree overlay.
import { mkdir, stat } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";

import {
  admitDocsScope,
  allowFixturesForScope,
  buildDocPathFilter,
  clearAdmittedDocsCache,
  collectAdmittedWebCacheFiles,
  docsAdmissionUnavailable,
  isOffline,
  isValidFiniteVector,
  resolveAutoDocsContext,
  resolveDocsDbPath,
  resolveOpenRouterKey,
  resolveProjectDocsContext,
  selectPriorityDocsIfGiant,
  shouldIncludeWebCache,
  type AdmittedDocs,
  type DocsLlmAdapter,
  type ProjectDocsContext,
  type ProjectDocsReady,
  type ProjectDocsUnavailable,
  type ProjectDocsUnavailableReason,
  type QmdDocsOptions,
} from "./docs-admission.ts";
import { listDirtyDocPaths, parseDirtyDocSections } from "./docs-dirty-overlay.ts";
import {
  buildLexicalSubQueries,
  computePositionAwareRrf,
  cosineSimilarity,
  decodeVectorBlob,
  deleteDocsMeta,
  DOCS_ENGINE_FORMAT,
  DOCS_PREAMBLE_SELECTOR,
  encodeLocalPiNavVectors,
  encodeVectorBlob,
  ensureDocsSchema,
  extractBestSnippet,
  formatUntrustedWebBadge,
  getDocsMeta,
  hasLegacyDocsSchema,
  identifierFieldBoost,
  isWebCacheDocPath,
  localSemanticModelDirectory,
  openDocsDatabase,
  persistS1CacheRows,
  positionAwareBlend,
  readWebCacheSidecarMeta,
  rerankCandidatesWithSystemOne,
  resolveS1Endpoint,
  resolveS1Model,
  S1_MAX_RERANK_CANDIDATES,
  setDocsMeta,
  type DocOrigin,
  type DocsDatabase,
  type RankedListInput,
  type S1AuthorityChoice,
  type S1RerankCandidate,
  type S1RerankOutput,
  type S1RerankScore,
} from "./docs-engine.ts";
import {
  authorityRole,
  AUTO_NARROWED_PRIORITY_NOTE,
  boundedReason,
  canonicalDirectory,
  EXACT_TITLE_PRIOR,
  GIANT_DOCS_MAX_BYTES,
  GIANT_DOCS_MAX_FILES,
  isContainedRealPath,
  isIndexableDocPath,
  isNoiseDocPath,
  isPathInside,
  isWebCacheScope,
  rolePrior,
  sha256Hex,
  titleRelevancePrior,
  virtualSectionPath,
} from "./docs-primitives.ts";
import {
  cacheProjectedSections,
  clearProjectedMarkdownCache,
  currentProjection,
  projectMarkdown,
  type CurrentProjection,
} from "./docs-projection.ts";
import { invalidateCorpusCache } from "./navigation-corpus-policy.ts";
import { callPiNav } from "./pi-nav-native.ts";

export {
  authorityRole,
  AUTO_NARROWED_PRIORITY_NOTE,
  GIANT_DOCS_MAX_BYTES,
  GIANT_DOCS_MAX_FILES,
  resolveAutoDocsContext,
  resolveProjectDocsContext,
  type DocsLlmAdapter,
  type ProjectDocsContext,
  type ProjectDocsReady,
  type ProjectDocsUnavailable,
  type ProjectDocsUnavailableReason,
  type QmdDocsOptions,
};

const MIN_SEMANTIC_RERANK_SCORE = 0.6;
const MIN_SEMANTIC_VECTOR_SCORE = 0.55;
const MIN_VECTOR_RESCUE_RERANK_SCORE = 0.8;

export function clearDocsSearchCaches(): void {
  clearAdmittedDocsCache();
  clearProjectedMarkdownCache();
}

function s1AuthorityAdjustment(authority: S1AuthorityChoice): number {
  if (authority === "current_normative") return 0.04;
  if (authority === "historical_plan") return -0.08;
  if (authority === "deprecated") return -0.12;
  if (authority === "example_only") return -0.05;
  return 0;
}

function normalizeRequestedPaths(root: string, paths: string[]): string[] {
  return [...new Set(
    paths
      .map(value => relative(root, resolve(root, String(value).replace(/:\d+(?:[-+]\d+)?(?:,.*)?$/, ""))).replace(/\\/g, "/"))
      .filter(path => path && path !== ".." && !path.startsWith("../") && isIndexableDocPath(path)),
  )].sort();
}

function deleteDocSections(db: DocsDatabase, docPath: string): { deleted: number; hadVectors: number } {
  const stats = db.prepare("SELECT COUNT(*) AS total, SUM(CASE WHEN embedding IS NOT NULL THEN 1 ELSE 0 END) AS vecs FROM docs_sections WHERE doc_path = ?").get(docPath);
  const deleted = Number(stats?.total ?? 0);
  const hadVectors = Number(stats?.vecs ?? 0);
  if (deleted > 0) {
    db.prepare("DELETE FROM docs_sections WHERE doc_path = ?").run(docPath);
  }
  return { deleted, hadVectors };
}

function fileLedger(db: DocsDatabase): Map<string, { sourceHash: string }> {
  const rows = db.prepare("SELECT path, source_hash FROM docs_files").all();
  return new Map(rows.map(row => [String(row.path), { sourceHash: String(row.source_hash) }]));
}

function ledgerGeneration(db: DocsDatabase): string {
  const rows = db.prepare("SELECT path, source_hash FROM docs_files ORDER BY path").all();
  return sha256Hex(JSON.stringify({ format: DOCS_ENGINE_FORMAT, files: rows }));
}

export async function syncQmdDocs(options: QmdDocsOptions): Promise<Record<string, unknown>> {
  const callNative = options.callNative ?? callPiNav;
  // Pre-inference privacy & admission gate BEFORE opening/creating any DB or reading files.
  const admitted = await admitDocsScope(options, callNative, false);
  const root = admitted.docsRoot;
  const { dbPath } = resolveDocsDbPath(options);
  await mkdir(dirname(dbPath), { recursive: true });

  const db = openDocsDatabase(dbPath, { readonly: false });
  ensureDocsSchema(db);
  const formatChanged = getDocsMeta(db, "format") !== DOCS_ENGINE_FORMAT;
  const now = new Date().toISOString();
  let changed = 0;
  let removed = 0;
  let unchanged = 0;
  let orphanedVectors = 0;
  let autoNarrowed = false;

  try {
    if (formatChanged) {
      db.exec("DELETE FROM docs_sections; DELETE FROM docs_files; DELETE FROM s1_cache;");
    }

    const requested = options.paths?.length ? normalizeRequestedPaths(root, options.paths) : undefined;
    const basePaths = (requested ? requested.filter(path => admitted.admitted.has(path)) : admitted.files).slice().sort();
    const narrowed = !requested && options.priorityCapOnGiant
      ? selectPriorityDocsIfGiant(admitted, basePaths)
      : { paths: basePaths, autoNarrowed: false };
    autoNarrowed = narrowed.autoNarrowed;
    const currentPaths = narrowed.paths;
    const ledger = fileLedger(db);

    // Retire every active/ledger document that is no longer admitted without opening excluded source.
    const existingDocPaths = db.prepare("SELECT DISTINCT doc_path FROM docs_sections").all().map(r => String(r.doc_path));
    for (const activeDocPath of existingDocPaths) {
      if (admitted.admitted.has(activeDocPath)) continue;
      const stats = deleteDocSections(db, activeDocPath);
      removed += stats.deleted;
      orphanedVectors += stats.hadVectors;
      db.prepare("DELETE FROM docs_files WHERE path = ?").run(activeDocPath);
    }
    for (const oldPath of ledger.keys()) {
      if (admitted.admitted.has(oldPath)) continue;
      const stats = deleteDocSections(db, oldPath);
      removed += stats.deleted;
      orphanedVectors += stats.hadVectors;
      db.prepare("DELETE FROM docs_files WHERE path = ?").run(oldPath);
    }

    const upsertSection = db.prepare(`
      INSERT INTO docs_sections(
        virtual_path, doc_path, selector, title, hierarchy, level, parent,
        start_line, end_line, source_hash, content_hash, authority_role,
        source_url, origin, fetched_at, body, retrieval_text, embedding, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
      ON CONFLICT(virtual_path) DO UPDATE SET
        doc_path = excluded.doc_path,
        selector = excluded.selector,
        title = excluded.title,
        hierarchy = excluded.hierarchy,
        level = excluded.level,
        parent = excluded.parent,
        start_line = excluded.start_line,
        end_line = excluded.end_line,
        source_hash = excluded.source_hash,
        content_hash = excluded.content_hash,
        authority_role = excluded.authority_role,
        source_url = excluded.source_url,
        origin = excluded.origin,
        fetched_at = excluded.fetched_at,
        body = excluded.body,
        retrieval_text = excluded.retrieval_text,
        embedding = CASE WHEN docs_sections.content_hash = excluded.content_hash THEN docs_sections.embedding ELSE NULL END,
        updated_at = excluded.updated_at
    `);

    const upsertFile = db.prepare(`
      INSERT INTO docs_files(path, source_hash, size, mtime_ms, refreshed_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET
        source_hash = excluded.source_hash,
        size = excluded.size,
        mtime_ms = excluded.mtime_ms,
        refreshed_at = excluded.refreshed_at
    `);

    for (const docPath of currentPaths) {
      const absolute = resolve(root, docPath);
      if (!isPathInside(root, absolute)) continue;
      let bytes: Buffer;
      let info: { mtimeMs: number };
      try {
        bytes = Buffer.from(admitted.filesystem.readFileSync(absolute, "utf8") as string, "utf8");
        info = admitted.filesystem.statSync(absolute);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
        const stats = deleteDocSections(db, docPath);
        removed += stats.deleted;
        orphanedVectors += stats.hadVectors;
        db.prepare("DELETE FROM docs_files WHERE path = ?").run(docPath);
        continue;
      }

      const sourceHash = sha256Hex(bytes);
      const prior = ledger.get(docPath);
      if (!formatChanged && prior?.sourceHash === sourceHash) {
        unchanged++;
        continue;
      }

      const projected = await projectMarkdown(admitted, docPath, bytes, sourceHash, callNative, options.signal);
      if (sha256Hex(admitted.filesystem.readFileSync(absolute, "utf8") as string) !== sourceHash) {
        throw new Error(`Markdown changed while projecting docs sections: ${docPath}`);
      }
      if (!options.callNative) {
        cacheProjectedSections(absolute, docPath, sourceHash, new Map(projected.map(s => [s.selector, s])));
      }
      const existingRows = db.prepare("SELECT virtual_path, content_hash, title, embedding IS NOT NULL AS has_vec FROM docs_sections WHERE doc_path = ?").all(docPath);
      const existingByVp = new Map(existingRows.map(r => [String(r.virtual_path), r]));
      const activeVps = new Set(projected.map(s => s.virtualPath));

      const ownerRel = relative(admitted.ownerRoot, absolute).replace(/\\/g, "/");
      const isWebOrigin = isWebCacheDocPath(ownerRel) || isWebCacheScope(admitted.ownerRoot, root);
      const origin: DocOrigin = isWebOrigin ? "web_cache" : "workspace";
      const sidecar = isWebOrigin ? readWebCacheSidecarMeta(absolute) : undefined;
      const applyFile = db.transaction(() => {
        for (const section of projected) {
          const prev = existingByVp.get(section.virtualPath);
          if (!prev || String(prev.content_hash) !== section.retrievalHash || String(prev.title) !== section.title) {
            if (prev && Number(prev.has_vec) === 1 && String(prev.content_hash) !== section.retrievalHash) {
              orphanedVectors++;
            }
            changed++;
          }
          const resolvedSourceUrl = sidecar?.sourceUrl ?? section.sourceUrl ?? null;
          const resolvedFetchedAt = sidecar?.fetchedAt ?? null;
          upsertSection.run(
            section.virtualPath,
            section.docPath,
            section.selector,
            section.title,
            section.hierarchy,
            section.level,
            section.parent ?? null,
            section.startLine,
            section.endLine,
            section.sourceHash,
            section.retrievalHash,
            section.authorityRole,
            resolvedSourceUrl,
            origin,
            resolvedFetchedAt,
            section.body,
            section.retrievalText,
            now,
          );
        }
        for (const prev of existingRows) {
          const vp = String(prev.virtual_path);
          if (!activeVps.has(vp)) {
            db.prepare("DELETE FROM docs_sections WHERE virtual_path = ?").run(vp);
            removed++;
            if (Number(prev.has_vec) === 1) orphanedVectors++;
          }
        }
        upsertFile.run(docPath, sourceHash, bytes.length, info.mtimeMs, now);
      });
      applyFile();
    }

    admitted.filesystem.assertCurrent();

    const generation = ledgerGeneration(db);
    setDocsMeta(db, "format", DOCS_ENGINE_FORMAT);
    setDocsMeta(db, "docs_root", root);
    setDocsMeta(db, "generation", generation);
    setDocsMeta(db, "indexed_at", now);
    if (autoNarrowed) setDocsMeta(db, "auto_narrowed", "priority_docs");
    else deleteDocsMeta(db, "auto_narrowed");

    // Optional vector encoding: custom test LLM adapter OR local `pi-nav` `model2vec`.
    let embeddingSummary: Record<string, unknown> = { updated: 0, mode: "lexical" };
    let semantic: { status: "ready" | "degraded" | "unavailable"; reason?: string } = {
      status: "unavailable",
      reason: "provider_not_configured",
    };
    const openRouterKey = resolveOpenRouterKey(options);
    const effectiveSemanticProvider: QmdDocsOptions["semanticProvider"] =
      (options.semanticProvider === "zeroentropy" || options.semanticProvider === "voyage")
        ? (openRouterKey && !isOffline(options) && options.allowCloud !== false ? "openrouter" : "local")
        : options.semanticProvider;
    let semanticProviderName: string | undefined = effectiveSemanticProvider;
    let embeddingModelName: string | undefined;
    let rerankerModelName: string | undefined;

    const missingVecRows = db.prepare("SELECT id, retrieval_text FROM docs_sections WHERE embedding IS NULL ORDER BY id").all();
    const localModelDir = localSemanticModelDirectory();
    if (options.llm) {
      semanticProviderName = options.semanticProvider ?? "local";
      embeddingModelName = options.llm.embedModelName ?? "custom-embed";
      rerankerModelName = options.llm.rerankModelName ?? "custom-rerank";
      try {
        if (missingVecRows.length > 0) {
          const texts = missingVecRows.map(r => String(r.retrieval_text));
          const vectors = options.llm.embedBatch
            ? await options.llm.embedBatch(texts)
            : options.llm.embed
              ? await Promise.all(texts.map(t => options.llm!.embed!(t)))
              : [];
          if (vectors.length !== missingVecRows.length) throw new Error("embedding batch count mismatch");
          const updateVec = db.prepare("UPDATE docs_sections SET embedding = ? WHERE id = ?");
          const storeAll = db.transaction(() => {
            for (let i = 0; i < missingVecRows.length; i++) {
              const entry = vectors[i];
              if (!entry || !isValidFiniteVector(entry.embedding)) throw new Error("invalid embedding vector");
              updateVec.run(encodeVectorBlob(entry.embedding), Number(missingVecRows[i]!.id));
            }
          });
          storeAll();
          embeddingSummary = { updated: missingVecRows.length, mode: "semantic" };
        } else {
          embeddingSummary = { updated: 0, mode: "semantic" };
        }
        semantic = { status: "ready" };
      } catch (error) {
        embeddingSummary = { errors: 1, failures: [{ reason: boundedReason(error) }], mode: "semantic" };
        semantic = { status: "degraded", reason: "provider_embedding_failed" };
      }
    } else if (localModelDir && (effectiveSemanticProvider === "local" || effectiveSemanticProvider === "openrouter")) {
      semanticProviderName = effectiveSemanticProvider;
      embeddingModelName = "pi-nav-model2vec-256d";
      rerankerModelName = openRouterKey ? resolveS1Model(options.s1Model, options.env) : undefined;
      try {
        if (missingVecRows.length > 0) {
          const texts = missingVecRows.map(r => String(r.retrieval_text));
          const encoded = await encodeLocalPiNavVectors(admitted.ownerRoot, texts, callNative, options.signal, localModelDir);
          if (!encoded) throw new Error("pi_nav_semantic_encode returned no vectors");
          const updateVec = db.prepare("UPDATE docs_sections SET embedding = ? WHERE id = ?");
          const storeAll = db.transaction(() => {
            for (let i = 0; i < missingVecRows.length; i++) {
              updateVec.run(encodeVectorBlob(encoded[i]!), Number(missingVecRows[i]!.id));
            }
          });
          storeAll();
          embeddingSummary = { updated: missingVecRows.length, mode: "local_model2vec" };
        } else {
          embeddingSummary = { updated: 0, mode: "local_model2vec" };
        }
        semantic = { status: "ready" };
      } catch (error) {
        if (effectiveSemanticProvider === "openrouter" && openRouterKey && !isOffline(options) && options.allowCloud !== false) {
          embeddingModelName = undefined;
          embeddingSummary = { updated: 0, mode: "fts5_plus_s1", localFallbackReason: boundedReason(error) };
          semantic = { status: "ready" };
        } else {
          embeddingSummary = { errors: 1, failures: [{ reason: boundedReason(error) }], mode: "local_model2vec" };
          semantic = { status: "degraded", reason: "local_embedding_failed" };
        }
      }
    } else if (effectiveSemanticProvider === "openrouter") {
      semanticProviderName = "openrouter";
      rerankerModelName = resolveS1Model(options.s1Model, options.env);
      if (isOffline(options) || options.allowCloud === false) {
        semantic = { status: "unavailable", reason: "offline_or_cloud_disabled" };
      } else if (!openRouterKey) {
        semantic = { status: "unavailable", reason: "openrouter_api_key_missing" };
      } else {
        semantic = { status: "ready" };
        embeddingSummary = { updated: 0, mode: "fts5_plus_s1" };
      }
    } else if (effectiveSemanticProvider === "local") {
      semanticProviderName = "local";
      semantic = { status: "unavailable", reason: "local_model2vec_not_provisioned" };
    }

    const totalSections = Number(db.prepare("SELECT COUNT(*) AS count FROM docs_sections").get()?.count ?? 0);
    const missingEmbeddings = Number(db.prepare("SELECT COUNT(*) AS count FROM docs_sections WHERE embedding IS NULL").get()?.count ?? 0);
    const totalFiles = Number(db.prepare("SELECT COUNT(*) AS count FROM docs_files").get()?.count ?? 0);
    const needsEmbedding = semanticProviderName === "openrouter" && !localModelDir && !options.llm ? 0 : missingEmbeddings;

    if (semantic.status === "ready" && semanticProviderName) {
      setDocsMeta(db, "semantic_provider", semanticProviderName);
      if (embeddingModelName) setDocsMeta(db, "embedding_model", embeddingModelName);
      if (rerankerModelName) setDocsMeta(db, "reranker_model", rerankerModelName);
    }

    const health = {
      totalSections,
      embeddedSections: totalSections - missingEmbeddings,
      needsEmbedding,
    };

    const providerLabel = semantic.status === "ready"
      ? (semanticProviderName === "openrouter" ? "docs-engine+openrouter-s1" : "docs-engine-local")
      : "docs-engine-lexical";
    const privacyLabel = semantic.status === "ready"
      ? (semanticProviderName === "openrouter" ? "local_index_cloud_rerank" : "local_index_local_inference")
      : "local_index";

    return {
      status: semantic.status === "ready" ? "ready" : "lexical_ready",
      semantic,
      semantic_provider: semanticProviderName,
      provider: providerLabel,
      embedding_model: embeddingModelName,
      reranker_model: rerankerModelName,
      privacy: privacyLabel,
      generation,
      sections: totalSections,
      files: totalFiles,
      changed,
      format_migrated: formatChanged,
      removed,
      unchanged,
      embedding: embeddingSummary,
      cleanup: {
        orphanedVectors,
        inactiveDocuments: removed,
        orphanedContent: removed,
      },
      health,
      ...(autoNarrowed ? { auto_narrowed: true, auto_narrowed_note: AUTO_NARROWED_PRIORITY_NOTE } : {}),
    };
  } finally {
    try { await options.llm?.dispose?.(); } catch {}
    db.close();
    // Policy revocation during maintenance/embedding must never report ready.
    admitted.filesystem.assertCurrent();
  }
}

interface StoredSectionRow {
  id: number;
  virtual_path: string;
  doc_path: string;
  selector: string;
  title: string;
  hierarchy: string;
  level: number;
  parent: string | null;
  start_line: number;
  end_line: number;
  source_hash: string;
  content_hash: string;
  authority_role: string;
  source_url: string | null;
  origin?: string | null;
  fetched_at?: string | null;
  body: string;
  retrieval_text: string;
  embedding: Uint8Array | null;
}

export async function searchDocsWithQmd(query: string, options: QmdDocsOptions): Promise<any> {
  const { dbPath } = resolveDocsDbPath(options);
  const callNative = options.callNative ?? callPiNav;
  let needsAutoIndex = false;
  let existingFileHasZeroSections = false;
  try {
    const info = await stat(dbPath);
    if (!info.isFile() || hasLegacyDocsSchema(dbPath)) {
      needsAutoIndex = true;
    } else if (options.autoIndexIfMissing === true) {
      let probeDb: DocsDatabase | undefined;
      try {
        probeDb = openDocsDatabase(dbPath, { readonly: true, timeoutMs: 1_000 });
        if (getDocsMeta(probeDb, "format") !== DOCS_ENGINE_FORMAT) {
          needsAutoIndex = true;
        } else {
          const secCount = Number(probeDb.prepare("SELECT COUNT(*) AS count FROM docs_sections").get()?.count ?? 0);
          if (secCount === 0) existingFileHasZeroSections = true;
        }
      } catch {
        needsAutoIndex = true;
      } finally {
        try { probeDb?.close(); } catch {}
      }
    }
  } catch {
    needsAutoIndex = true;
  }
  if (!needsAutoIndex && existingFileHasZeroSections && options.autoIndexIfMissing === true) {
    try {
      const probeAdmitted = await admitDocsScope(options, callNative, true);
      if (probeAdmitted.admitted.size > 0) needsAutoIndex = true;
    } catch {
      // Let normal admission path report unavailable below.
    }
  }
  if (needsAutoIndex) {
    if (options.autoIndexIfMissing === true) {
      await syncQmdDocs({ ...options, priorityCapOnGiant: options.priorityCapOnGiant ?? true });
    } else {
      return { status: "unavailable", semantic: { status: "unavailable", reason: "qmd_section_index_missing" }, reason: "qmd_section_index_missing", results: [] };
    }
  }

  let admitted: AdmittedDocs;
  try {
    admitted = await admitDocsScope(options, callNative, true);
  } catch {
    return docsAdmissionUnavailable();
  }
  const db = openDocsDatabase(dbPath, { readonly: true });
  let snapshot = false;
  let pendingS1CacheRows: S1RerankOutput["newCacheRows"] = [];

  try {
    // Pin ownership, admission metadata, FTS5, vectors, and s1_cache to one read-only SQLite snapshot.
    db.exec("BEGIN");
    snapshot = true;

    if (getDocsMeta(db, "format") !== DOCS_ENGINE_FORMAT) {
      return { status: "unavailable", semantic: { status: "unavailable", reason: "qmd_section_index_missing_or_stale" }, reason: "qmd_section_index_missing_or_stale", results: [] };
    }
    const storedRoot = getDocsMeta(db, "docs_root");
    if (!storedRoot || canonicalDirectory(storedRoot) !== admitted.docsRoot) {
      return docsAdmissionUnavailable();
    }

    // Mandatory pre-inference privacy & admission gate: withhold immediately if ANY stored document is no longer admitted.
    const webCacheExcludedByCaller = options.includeWebCache === false;
    const storedDocPaths = db.prepare("SELECT DISTINCT doc_path FROM docs_sections").all().map(r => String(r.doc_path));
    for (const docPath of storedDocPaths) {
      if (webCacheExcludedByCaller && isWebCacheDocPath(docPath)) continue;
      if (!admitted.admitted.has(docPath)) return docsAdmissionUnavailable();
    }
    admitted.filesystem.assertCurrent();
    const started = performance.now();
    const totalSections = Number(db.prepare("SELECT COUNT(*) AS count FROM docs_sections").get()?.count ?? 0);
    const missingEmbeddings = Number(db.prepare("SELECT COUNT(*) AS count FROM docs_sections WHERE embedding IS NULL").get()?.count ?? 0);
    const health = {
      totalSections,
      embeddedSections: totalSections - missingEmbeddings,
      needsEmbedding: missingEmbeddings,
    };

    const asksForPlan = /\b(plan|planned|history|historical|roadmap|future|phase|workstream)\b/i.test(query);
    const autoNarrowedNote = getDocsMeta(db, "auto_narrowed") === "priority_docs" ? AUTO_NARROWED_PRIORITY_NOTE : undefined;
    const docPathFilter = buildDocPathFilter(options.pathFilter, options.globFilter);
    const exactPathFilter = String(options.pathFilter ?? "").trim().replace(/\\/g, "/").replace(/^\.\//, "") || undefined;

    // 1. Lexical Lane: FTS5 bm25(fts_sections, 3.5, 1.5, 1.0) + identifier field boost
    const subQueries = buildLexicalSubQueries(query, options.pathHints);
    const rrfLists: RankedListInput[] = [];
    const ftsScoresById = new Map<number, number[]>();

    const ftsStmt = exactPathFilter
      ? db.prepare(`
          SELECT s.id, s.doc_path, s.title, s.hierarchy, s.body, bm25(fts_sections, 3.5, 1.5, 1.0) AS bm25_score
          FROM fts_sections
          JOIN docs_sections s ON s.id = fts_sections.rowid
          WHERE fts_sections MATCH ? AND s.doc_path = ?
          ORDER BY bm25_score ASC
          LIMIT 40
        `)
      : docPathFilter
        ? db.prepare(`
            SELECT s.id, s.doc_path, s.title, s.hierarchy, s.body, bm25(fts_sections, 3.5, 1.5, 1.0) AS bm25_score
            FROM fts_sections
            JOIN docs_sections s ON s.id = fts_sections.rowid
            WHERE fts_sections MATCH ?
            ORDER BY bm25_score ASC
          `)
        : db.prepare(`
            SELECT s.id, s.doc_path, s.title, s.hierarchy, s.body, bm25(fts_sections, 3.5, 1.5, 1.0) AS bm25_score
            FROM fts_sections
            JOIN docs_sections s ON s.id = fts_sections.rowid
            WHERE fts_sections MATCH ?
            ORDER BY bm25_score ASC
            LIMIT 40
          `);

    for (const sub of subQueries) {
      let rows: Array<Record<string, unknown>> = [];
      try {
        rows = exactPathFilter ? ftsStmt.all(sub.match, exactPathFilter) : ftsStmt.all(sub.match);
      } catch {
        continue;
      }
      if (webCacheExcludedByCaller) {
        rows = rows.filter(row => !isWebCacheDocPath(String(row.doc_path ?? "")));
      }
      if (docPathFilter) {
        rows = rows.filter(row => docPathFilter(String(row.doc_path ?? ""))).slice(0, 40);
      }
      const scored = rows.map(row => {
        const id = Number(row.id);
        const bm25Mag = Math.abs(Number(row.bm25_score ?? 0));
        const baseLex = bm25Mag / (1 + bm25Mag);
        const boost = identifierFieldBoost(query, String(row.title ?? ""), String(row.hierarchy ?? ""), String(row.body ?? ""));
        const combined = Math.min(1, Math.max(0.05, baseLex + boost));
        return { id, rawScore: combined };
      });
      scored.sort((a, b) => b.rawScore - a.rawScore);
      for (const item of scored) {
        const existing = ftsScoresById.get(item.id) ?? [];
        existing.push(item.rawScore);
        ftsScoresById.set(item.id, existing);
      }
      rrfLists.push({ weight: sub.weight, items: scored });
    }

    // 2. Vector Lane
    const vectorScoresById = new Map<number, number[]>();
    const hasStoredVectors = health.embeddedSections > 0;
    const localModelDir = localSemanticModelDirectory();
    const openRouterKey = resolveOpenRouterKey(options);
    const s1Eligible = !options.llm && Boolean(openRouterKey) && !isOffline(options) && options.allowCloud !== false;

    let semantic: { status: "ready" | "degraded" | "unavailable"; reason?: string } = {
      status: "unavailable",
      reason: "provider_not_configured",
    };
    let semanticProviderName: string | undefined = options.semanticProvider ?? getDocsMeta(db, "semantic_provider");
    let embeddingModelName: string | undefined = getDocsMeta(db, "embedding_model");
    let rerankerModelName: string | undefined = getDocsMeta(db, "reranker_model");

    let queryVector: Float32Array | undefined;
    let vectorDegradedReason: string | undefined;

    if (options.llm && hasStoredVectors) {
      semanticProviderName = options.semanticProvider ?? "local";
      embeddingModelName = options.llm.embedModelName ?? embeddingModelName;
      rerankerModelName = options.llm.rerankModelName ?? rerankerModelName;
      try {
        const batch = options.llm.embedBatch
          ? await options.llm.embedBatch([query])
          : options.llm.embed
            ? [await options.llm.embed(query)]
            : [];
        const first = batch?.[0];
        if (!first || !isValidFiniteVector(first.embedding)) {
          throw new Error("query_embedding_unavailable");
        }
        queryVector = Float32Array.from(first.embedding);
      } catch (error) {
        vectorDegradedReason = `provider_query_failed: ${boundedReason(error)}`;
      }
    } else if (!options.llm && hasStoredVectors && localModelDir) {
      try {
        const encoded = await encodeLocalPiNavVectors(admitted.ownerRoot, [query], callNative, options.signal, localModelDir);
        if (encoded?.[0]) {
          queryVector = encoded[0];
          embeddingModelName = "pi-nav-model2vec-256d";
        }
      } catch (error) {
        vectorDegradedReason = `local_query_embedding_failed: ${boundedReason(error)}`;
      }
    }

    if (queryVector) {
      const vecRows = db.prepare("SELECT id, doc_path, embedding FROM docs_sections WHERE embedding IS NOT NULL").all();
      const vecRanked: Array<{ id: number; rawScore: number }> = [];
      for (const row of vecRows) {
        if (docPathFilter && !docPathFilter(String(row.doc_path ?? ""))) continue;
        const vec = decodeVectorBlob(row.embedding);
        if (!vec || vec.length !== queryVector.length) continue;
        const sim = cosineSimilarity(queryVector, vec);
        if (Number.isFinite(sim) && sim > 0.05) {
          vecRanked.push({ id: Number(row.id), rawScore: sim });
        }
      }
      vecRanked.sort((a, b) => b.rawScore - a.rawScore);
      const topVec = vecRanked.slice(0, 40);
      for (const item of topVec) {
        const list = vectorScoresById.get(item.id) ?? [];
        list.push(item.rawScore);
        vectorScoresById.set(item.id, list);
      }
      if (topVec.length > 0) {
        rrfLists.push({ weight: 1.5, items: topVec });
      }
    }

    // 3. Position-Aware RRF Fusion (k = 60)
    const rrfScores = computePositionAwareRrf(rrfLists);
    const candidateIds = [...rrfScores.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 40)
      .map(([id]) => id);

    const rowsById = new Map<number, StoredSectionRow>();
    if (candidateIds.length > 0) {
      const placeholders = candidateIds.map(() => "?").join(", ");
      const fetched = db.prepare(`SELECT * FROM docs_sections WHERE id IN (${placeholders})`).all(...candidateIds);
      for (const row of fetched) {
        if (webCacheExcludedByCaller && isWebCacheDocPath(String(row.doc_path ?? ""))) continue;
        rowsById.set(Number(row.id), row as unknown as StoredSectionRow);
      }
    }
    const orderedCandidates = candidateIds.map(id => rowsById.get(id)).filter((r): r is StoredSectionRow => Boolean(r));
    const maxRrf = orderedCandidates.length > 0 ? Math.max(...orderedCandidates.map(c => rrfScores.get(c.id) ?? 0), 1e-9) : 1;

    // 4. Optional Reranker: Custom LLM test seam OR Cached OpenRouter System One (`liquid/d1.2`)
    const rerankScoreById = new Map<number, number>();
    const s1DetailsById = new Map<number, S1RerankScore>();
    let s1Stats: { httpCalls: number; cacheHits: number } | undefined;

    if (options.llm) {
      if (vectorDegradedReason) {
        semantic = { status: "degraded", reason: vectorDegradedReason };
      } else if (options.llm.rerank && orderedCandidates.length > 0) {
        try {
          const rerankInput = orderedCandidates.slice(0, 20).map(row => ({
            file: row.virtual_path,
            title: row.title,
            text: row.retrieval_text,
          }));
          const reranked = await options.llm.rerank(query, rerankInput);
          for (const item of reranked?.results ?? []) {
            const target = orderedCandidates[item.index];
            if (target && Number.isFinite(item.score)) {
              rerankScoreById.set(target.id, Number(item.score));
            }
          }
          semantic = { status: "ready" };
        } catch (error) {
          semantic = { status: "degraded", reason: `provider_query_failed: ${boundedReason(error)}` };
        }
      } else if (queryVector) {
        semantic = { status: "ready" };
      }
    } else if (s1Eligible && orderedCandidates.length > 0) {
      const s1Model = resolveS1Model(options.s1Model, options.env);
      rerankerModelName = s1Model;
      semanticProviderName = "openrouter";
      const s1Candidates: S1RerankCandidate[] = orderedCandidates.slice(0, S1_MAX_RERANK_CANDIDATES).map(row => ({
        id: row.id,
        docPath: row.doc_path,
        title: row.title,
        hierarchy: row.hierarchy,
        contentHash: row.content_hash,
        snippet: extractBestSnippet(row.body, query, 500),
      }));
      const s1Out = await rerankCandidatesWithSystemOne({
        db,
        query,
        candidates: s1Candidates,
        apiKey: openRouterKey!,
        model: s1Model,
        endpoint: resolveS1Endpoint(options.s1Endpoint, options.env),
        root: admitted.ownerRoot,
        signal: options.signal,
        fetchImpl: options.fetchImpl,
        callNative,
      });
      s1Stats = { httpCalls: s1Out.httpCalls, cacheHits: s1Out.cacheHits };
      for (const [id, detail] of s1Out.scores) {
        s1DetailsById.set(id, detail);
        rerankScoreById.set(id, detail.relevant);
      }
      pendingS1CacheRows = options.persistS1Cache === false ? [] : s1Out.newCacheRows;
      if (s1Out.fallbackUsed && s1Out.scores.size > 0) {
        semantic = { status: "ready", reason: `s1_fallback_${s1Out.fallbackUsed}` };
      } else if (s1Out.error && s1Out.scores.size === 0) {
        semantic = { status: "degraded", reason: `provider_query_failed: ${s1Out.error}` };
      } else {
        semantic = { status: "ready" };
      }
    } else if (queryVector && !vectorDegradedReason) {
      semantic = { status: "ready" };
      semanticProviderName = semanticProviderName ?? "local";
    } else if (vectorDegradedReason) {
      semantic = { status: "degraded", reason: vectorDegradedReason };
    } else if (isOffline(options) && (options.semanticProvider === "openrouter" || options.s1Rerank)) {
      semantic = { status: "unavailable", reason: "offline_mode" };
    }

    // 5. Verify live current Markdown projections & build ranked output
    const projectionCache = new Map<string, Promise<CurrentProjection>>();
    const omitted = new Map<string, string>();
    let lowRerankWeak = 0;
    let weakVectorWeak = 0;
    let maxRerankScore: number | undefined;

    const results = (await Promise.all(orderedCandidates.map(async (row, rrfIdx) => {
      const rrfRank = rrfIdx + 1;
      const rrfScore = rrfScores.get(row.id) ?? 0;
      const rrfNorm = rrfScore / maxRrf;
      const ftsScores = ftsScoresById.get(row.id) ?? [];
      const vectorScores = vectorScoresById.get(row.id) ?? [];
      const rawRerank = rerankScoreById.get(row.id);
      const s1Detail = s1DetailsById.get(row.id);

      if (rawRerank !== undefined && Number.isFinite(rawRerank)) {
        maxRerankScore = maxRerankScore === undefined ? rawRerank : Math.max(maxRerankScore, rawRerank);
      }

      let projectedPromise = projectionCache.get(row.doc_path);
      if (!projectedPromise) {
        projectedPromise = currentProjection(admitted, options, row.doc_path);
        projectionCache.set(row.doc_path, projectedPromise);
      }
      const projection = await projectedPromise;
      const current = projection.sections.get(row.selector);
      if (projection.error || !current) {
        omitted.set(row.doc_path, projection.error ? `projection_failed: ${projection.error}` : "selector_missing_from_current_source");
        return undefined;
      }

      const role = current.authorityRole;
      const titlePrior = titleRelevancePrior(query, current.title);
      const weakReasons: string[] = [];

      if (semantic.status === "ready" && rawRerank !== undefined) {
        if (rawRerank < MIN_SEMANTIC_RERANK_SCORE) {
          lowRerankWeak++;
          weakReasons.push("low_reranker_signal");
        }
        if (
          titlePrior !== EXACT_TITLE_PRIOR
          && ftsScores.length === 0
          && (!vectorScores.length || Math.max(...vectorScores) < MIN_SEMANTIC_VECTOR_SCORE)
          && rawRerank < MIN_VECTOR_RESCUE_RERANK_SCORE
        ) {
          weakVectorWeak++;
          weakReasons.push("weak_vector_signal");
        }
      } else if (semantic.status === "ready" && rawRerank === undefined && rerankScoreById.size > 0) {
        lowRerankWeak++;
        weakReasons.push("low_reranker_signal");
      } else if (
        semantic.status === "ready"
        && rawRerank === undefined
        && rerankScoreById.size === 0
        && titlePrior !== EXACT_TITLE_PRIOR
        && ftsScores.length === 0
        && (!vectorScores.length || Math.max(...vectorScores) < 0.23)
      ) {
        weakVectorWeak++;
        weakReasons.push("weak_vector_signal");
      }

      const rawRolePrior = asksForPlan || titlePrior === EXACT_TITLE_PRIOR ? 0 : rolePrior(role);
      let retrievalScore: number;
      let authorityPrior = rawRolePrior;
      let finalScore: number;
      if (semantic.status === "ready" && s1Detail) {
        const negFactor = 1 - 0.5 * Math.max(0, Math.min(1, s1Detail.negation ?? 0));
        const s1AuthAdj = asksForPlan || titlePrior === EXACT_TITLE_PRIOR ? 0 : s1AuthorityAdjustment(s1Detail.authority);
        if (s1Detail.relevant < 0.15) {
          const vetoCap = 0.20 * rrfNorm;
          const raw = Math.max(0, positionAwareBlend(rrfRank, rrfNorm, s1Detail.relevant) * negFactor + Math.min(0, s1AuthAdj));
          retrievalScore = Math.min(vetoCap, raw);
          authorityPrior = rawRolePrior > 0 ? 0 : rawRolePrior;
          finalScore = Math.min(vetoCap, Math.max(0, retrievalScore + authorityPrior));
        } else {
          const blended = positionAwareBlend(rrfRank, rrfNorm, s1Detail.relevant) * negFactor;
          retrievalScore = Math.max(0, blended + s1AuthAdj);
          authorityPrior = rawRolePrior > 0 ? rawRolePrior * s1Detail.relevant : rawRolePrior;
          finalScore = retrievalScore + authorityPrior + titlePrior;
        }
      } else if (semantic.status === "ready" && rawRerank !== undefined) {
        retrievalScore = rawRerank;
        finalScore = retrievalScore + authorityPrior + titlePrior;
      } else if (ftsScores.length > 0) {
        retrievalScore = Math.max(...ftsScores) * 0.65 + rrfNorm * 0.35;
        finalScore = retrievalScore + authorityPrior + titlePrior;
      } else {
        const maxLocalVec = vectorScores.length > 0 ? Math.max(...vectorScores) : 0;
        retrievalScore = maxLocalVec > 0 ? Math.min(rrfNorm, rrfNorm * Math.min(1, maxLocalVec / 0.45)) : rrfNorm;
        finalScore = retrievalScore + authorityPrior + titlePrior;
      }

      if (finalScore >= 0.5) {
        const lowIdx = weakReasons.indexOf("low_reranker_signal");
        if (lowIdx >= 0) {
          weakReasons.splice(lowIdx, 1);
          lowRerankWeak = Math.max(0, lowRerankWeak - 1);
        }
      }
      const absDocPath = resolve(admitted.docsRoot, current.docPath);
      const ownerRelDoc = relative(admitted.ownerRoot, absDocPath).replace(/\\/g, "/");
      const isWebCacheHit = row.origin === "web_cache" || isWebCacheDocPath(ownerRelDoc) || isWebCacheScope(admitted.ownerRoot, admitted.docsRoot);
      const sidecarMeta = isWebCacheHit ? readWebCacheSidecarMeta(absDocPath) : undefined;
      const sourceUrl = sidecarMeta?.sourceUrl ?? current.sourceUrl ?? (row.source_url || undefined);
      const fetchedAt = sidecarMeta?.fetchedAt ?? (row.fetched_at || undefined);
      const untrustedBadge = isWebCacheHit ? formatUntrustedWebBadge(sourceUrl, ownerRelDoc) : undefined;
      const origin: DocOrigin = isWebCacheHit ? "web_cache" : "workspace";
      return {
        id: current.virtualPath,
        section_id: `${current.docPath}:${current.selector}`,
        doc_path: current.docPath,
        title: current.title,
        level: current.level,
        parent_id: current.parent,
        start_line: current.startLine,
        end_line: current.endLine,
        content_hash: current.sourceHash,
        authority_role: isWebCacheHit ? "untrusted_web" : role,
        origin,
        ...(isWebCacheHit ? { untrusted_web: true, untrusted_badge: untrustedBadge } : {}),
        selector: current.selector,
        ...(sourceUrl ? { source_url: sourceUrl } : {}),
        ...(fetchedAt ? { fetched_at: fetchedAt } : {}),
        _score: finalScore,
        project_navigation: {
          docs_authority_role: isWebCacheHit ? "untrusted_web" : role,
          qmd: {
            rank: 0,
            qmd_score: retrievalScore,
            native_score: rrfScore,
            rrf_rank: rrfRank,
            rrf_score: rrfScore,
            authority_prior: authorityPrior,
            title_prior: titlePrior,
            final_score: finalScore,
            origin,
            ...(sourceUrl ? { source_url: sourceUrl } : {}),
            ...(fetchedAt ? { fetched_at: fetchedAt } : {}),
            ...(untrustedBadge ? { untrusted_badge: untrustedBadge } : {}),
            snippet: extractBestSnippet(current.body, query),
            read_selector: current.selector === DOCS_PREAMBLE_SELECTOR || current.selector.startsWith("@lines-")
              ? `${current.docPath}:${current.startLine}..${current.endLine}`
              : `${current.docPath}:${current.selector}`,
            explain: {
              ftsScores,
              vectorScores,
              rrfRank,
              rrfScore,
              ...(rawRerank !== undefined ? { rerankScore: rawRerank } : {}),
              ...(s1Detail ? { s1: s1Detail } : {}),
            },
            answerability: semantic.status !== "ready"
              ? { status: "ranked_lead", reasons: ["semantic_answerability_not_assessed"] }
              : weakReasons.length
                ? { status: "weak_lead", reasons: [...new Set(weakReasons)] }
                : { status: "answer_bearing", reasons: [] },
          },
        },
      };
    }))).filter(Boolean) as any[];

    // Prevent un-reranked candidates (s1 == null) from leapfrogging S1-verified positive hits (s1.relevant >= 0.4).
    if (semantic.status === "ready" && s1DetailsById.size > 0) {
      let lowestS1Positive: number | undefined;
      for (const item of results) {
        const s1 = item?.project_navigation?.qmd?.explain?.s1 as S1RerankScore | undefined;
        if (s1 && s1.relevant >= 0.4) {
          lowestS1Positive = lowestS1Positive === undefined ? item._score : Math.min(lowestS1Positive, item._score);
        }
      }
      if (lowestS1Positive !== undefined) {
        const capBase = Math.max(0, lowestS1Positive - 0.05);
        for (const item of results) {
          const s1 = item?.project_navigation?.qmd?.explain?.s1 as S1RerankScore | undefined;
          if (!s1 && item._score >= lowestS1Positive) {
            const rrfRank = Number(item?.project_navigation?.qmd?.rrf_rank ?? 31);
            const capped = Math.max(0, Math.min(capBase, lowestS1Positive - 0.05) - Math.min(0.04, rrfRank * 1e-4));
            item._score = Math.min(capped, lowestS1Positive - 1e-4);
            item.project_navigation.qmd.final_score = item._score;
          }
        }
      }
    }

    // 6. Policy-gated dirty uncommitted `.md`/`.mdx`/`.txt` + fresh `.cache/web/` live overlay:
    // NEVER bypasses `scope.exclude`, `.gitignore`, `.pi/navigation/ignore`, independent child projects, or symlink containment.
    try {
      const dirtyRelFromOwner = await listDirtyDocPaths(admitted.ownerRoot);
      const includeWebOverlay = shouldIncludeWebCache(admitted.ownerRoot, admitted.docsRoot, options);
      const indexedFileMtimes = new Map<string, number>();
      if (includeWebOverlay) {
        for (const fRow of db.prepare("SELECT path, mtime_ms FROM docs_files").all()) {
          indexedFileMtimes.set(String(fRow.path), Number(fRow.mtime_ms ?? 0));
        }
      }
      const webOverlayFromOwner = includeWebOverlay
        ? collectAdmittedWebCacheFiles(admitted.ownerRoot, admitted.docsRoot)
        : [];
      const overlayCandidates = [...new Set([...dirtyRelFromOwner, ...webOverlayFromOwner])];
      const webOverlaySet = new Set(webOverlayFromOwner);
      const dirtyTerms = [...new Set(
        query
          .toLowerCase()
          .replace(/[^a-z0-9_./-]+/g, " ")
          .split(/\s+/)
          .filter(t => t.length >= 2),
      )];
      if (overlayCandidates.length > 0 && dirtyTerms.length > 0) {
        const docsPrefix = relative(admitted.ownerRoot, admitted.docsRoot).split(/[\\/]/).filter(Boolean).join("/");
        const webCache = isWebCacheScope(admitted.ownerRoot, admitted.docsRoot);
        const allowFixtures = allowFixturesForScope(docsPrefix, options);
        const existingKeyIndex = new Map<string, number>();
        results.forEach((item: any, idx: number) => {
          existingKeyIndex.set(`${item.doc_path}\0${item.selector}`, idx);
        });
        let freshOverlayAttempted = false;
        let freshOverlayAdmitted: AdmittedDocs | undefined;

        for (const ownerRel of overlayCandidates) {
          const isWebCandidate = webOverlaySet.has(ownerRel) || isWebCacheDocPath(ownerRel);
          if (!isWebCandidate && admitted.excludedPrefixes.some(prefix => ownerRel === prefix || ownerRel.startsWith(`${prefix}/`))) {
            continue;
          }
          const abs = resolve(admitted.ownerRoot, ownerRel);
          const contained = isContainedRealPath(admitted.docsRoot, abs);
          if (!contained.ok) continue;
          const relFromDocs = relative(admitted.docsRoot, contained.canonical).replace(/\\/g, "/");
          if (!relFromDocs || relFromDocs.startsWith("../") || isAbsolute(relFromDocs)) continue;
          if (!isIndexableDocPath(relFromDocs)) continue;
          if (exactPathFilter && relFromDocs !== exactPathFilter) continue;
          if (docPathFilter && !docPathFilter(relFromDocs)) continue;

          let overlayAdmitted: AdmittedDocs | undefined;
          if (admitted.admitted.has(relFromDocs)) {
            overlayAdmitted = admitted;
          } else {
            if (!webCache && !isWebCandidate && (isNoiseDocPath(relFromDocs, allowFixtures) || /(?:^|\/)\.[^/]/.test(relFromDocs))) {
              continue;
            }
            if (options.callNative) continue;
            if (!freshOverlayAttempted) {
              freshOverlayAttempted = true;
              invalidateCorpusCache(admitted.ownerRoot);
              freshOverlayAdmitted = await admitDocsScope(options, callNative, false);
            }
            if (freshOverlayAdmitted?.admitted.has(relFromDocs)) {
              overlayAdmitted = freshOverlayAdmitted;
            }
          }
          if (!overlayAdmitted) continue;

          let raw = "";
          let st: { isFile(): boolean; size: number; mtimeMs: number };
          try {
            st = overlayAdmitted.filesystem.statSync(contained.canonical);
            if (!st.isFile() || st.size > 512 * 1024) continue;
            // If a web-cache file is already fresh in SQLite, skip duplicate live overlay parsing.
            if (isWebCandidate && !dirtyRelFromOwner.includes(ownerRel)) {
              const indexedMtime = indexedFileMtimes.get(relFromDocs);
              if (indexedMtime !== undefined && Math.abs(indexedMtime - st.mtimeMs) < 1) continue;
            }
            raw = overlayAdmitted.filesystem.readFileSync(contained.canonical, "utf8") as string;
          } catch {
            continue;
          }
          const isWebOrigin = isWebCandidate || webCache;
          const sidecar = isWebOrigin ? readWebCacheSidecarMeta(contained.canonical) : undefined;
          const dirtySections = parseDirtyDocSections(relFromDocs, raw);
          for (const sec of dirtySections) {
            const haystack = `${sec.title}\n${sec.hierarchy}\n${sec.body}`.toLowerCase();
            const matched = dirtyTerms.filter(t => haystack.includes(t));
            if (matched.length === 0) continue;
            const coverage = matched.length / dirtyTerms.length;
            const titleBoost = titleRelevancePrior(query, sec.title);
            const idBoost = identifierFieldBoost(query, sec.title, sec.hierarchy, sec.body);
            const role = isWebOrigin ? "untrusted_web" : authorityRole(relFromDocs, raw.slice(0, 1600));
            const rawRolePrior = isWebOrigin || asksForPlan || titleBoost === EXACT_TITLE_PRIOR ? 0 : rolePrior(role);
            const dirtyScore = Math.min(1.35, 0.35 + coverage * 0.55 + idBoost * 0.5) + rawRolePrior + titleBoost;
            const localSelector = sec.selector.includes("::")
              ? sec.selector.slice(sec.selector.indexOf("::") + 2)
              : `@lines-${sec.startLine}..${sec.endLine}`;
            const readSelector = sec.selector.includes("::")
              ? sec.selector
              : `${relFromDocs}:${sec.startLine}..${sec.endLine}`;
            const sourceUrl = sidecar?.sourceUrl ?? sec.sourceUrl;
            const fetchedAt = sidecar?.fetchedAt;
            const untrustedBadge = isWebOrigin ? formatUntrustedWebBadge(sourceUrl, ownerRel) : undefined;
            const origin: DocOrigin = isWebOrigin ? "web_cache" : "workspace";
            const key = `${relFromDocs}\0${localSelector}`;
            const existingIdx = existingKeyIndex.get(key);
            if (existingIdx !== undefined) {
              const prev = results[existingIdx];
              if (!isWebOrigin) prev.dirty = true;
              prev.start_line = sec.startLine;
              prev.end_line = sec.endLine;
              prev.content_hash = sec.contentHash;
              prev.origin = origin;
              if (sourceUrl) prev.source_url = sourceUrl;
              if (fetchedAt) prev.fetched_at = fetchedAt;
              if (untrustedBadge) {
                prev.untrusted_web = true;
                prev.untrusted_badge = untrustedBadge;
                prev.project_navigation.qmd.untrusted_badge = untrustedBadge;
              }
              prev.project_navigation.qmd.origin = origin;
              prev.project_navigation.qmd.snippet = extractBestSnippet(sec.body, query);
              prev.project_navigation.qmd.read_selector = readSelector;
              if (dirtyScore > prev._score) {
                prev._score = dirtyScore;
                prev.project_navigation.qmd.final_score = dirtyScore;
              }
            } else {
              existingKeyIndex.set(key, results.length);
              results.push({
                id: virtualSectionPath(relFromDocs, localSelector),
                section_id: `${relFromDocs}:${localSelector}`,
                doc_path: relFromDocs,
                title: sec.title,
                level: sec.level,
                parent_id: undefined,
                start_line: sec.startLine,
                end_line: sec.endLine,
                content_hash: sec.contentHash,
                authority_role: role,
                origin,
                ...(isWebOrigin ? { untrusted_web: true, untrusted_badge: untrustedBadge } : {}),
                selector: localSelector,
                ...(!isWebOrigin ? { dirty: true } : {}),
                ...(sourceUrl ? { source_url: sourceUrl } : {}),
                ...(fetchedAt ? { fetched_at: fetchedAt } : {}),
                _score: dirtyScore,
                project_navigation: {
                  docs_authority_role: role,
                  qmd: {
                    rank: 0,
                    qmd_score: dirtyScore,
                    native_score: dirtyScore,
                    rrf_rank: results.length + 1,
                    rrf_score: dirtyScore,
                    authority_prior: rawRolePrior,
                    title_prior: titleBoost,
                    final_score: dirtyScore,
                    origin,
                    ...(sourceUrl ? { source_url: sourceUrl } : {}),
                    ...(fetchedAt ? { fetched_at: fetchedAt } : {}),
                    ...(untrustedBadge ? { untrusted_badge: untrustedBadge } : {}),
                    snippet: extractBestSnippet(sec.body, query),
                    read_selector: readSelector,
                    explain: { ftsScores: [coverage], vectorScores: [], rrfRank: results.length + 1, rrfScore: dirtyScore, ...(isWebOrigin ? { webCacheOverlay: true } : { dirtyOverlay: true }) },
                    answerability: { status: "ranked_lead", reasons: [isWebOrigin ? "web_cache_overlay" : "dirty_uncommitted_overlay"] },
                  },
                },
              });
            }
          }
        }
      }
    } catch {
      // Best-effort dirty/web-cache overlay never breaks committed docs search.
    }

    results.sort((a: any, b: any) => b._score - a._score);
    // Enforce per-document diversity: at most 2 sections from the same document when >=3 distinct docs match.
    const distinctDocs = new Set(results.map((item: any) => String(item.doc_path ?? "")).filter(Boolean));
    if (distinctDocs.size >= 3) {
      const perDoc = new Map<string, number>();
      const diverse: any[] = [];
      const overflow: any[] = [];
      for (const item of results) {
        const docKey = String(item.doc_path ?? "");
        const count = perDoc.get(docKey) ?? 0;
        if (count < 2) {
          perDoc.set(docKey, count + 1);
          diverse.push(item);
        } else {
          overflow.push(item);
        }
      }
      results.length = 0;
      results.push(...diverse, ...overflow);
    }
    results.forEach((item: any, index: number) => {
      item.project_navigation.qmd.rank = index + 1;
    });
    const answerBearingCount = results.filter((item: any) => item.project_navigation.qmd.answerability.status === "answer_bearing").length;
    const weakLeadCount = results.filter((item: any) => item.project_navigation.qmd.answerability.status === "weak_lead").length;

    const providerLabel = semantic.status === "ready"
      ? (semanticProviderName === "openrouter" ? "docs-engine+openrouter-s1" : "docs-engine-local")
      : "docs-engine-lexical";
    const privacyLabel = semantic.status === "ready"
      ? (semanticProviderName === "openrouter" ? "local_index_cloud_rerank" : "local_index_local_inference")
      : "local_index";

    return {
      status: semantic.status === "ready" ? "ready" : "lexical_ready",
      semantic,
      provider: providerLabel,
      semantic_provider: semanticProviderName,
      embedding_model: embeddingModelName,
      reranker_model: rerankerModelName,
      privacy: privacyLabel,
      generation: getDocsMeta(db, "generation"),
      latency_ms: Math.round(performance.now() - started),
      health,
      ...(s1Stats ? { s1_rerank: s1Stats } : {}),
      ...(autoNarrowedNote ? { auto_narrowed: true, auto_narrowed_note: autoNarrowedNote } : {}),
      candidate_window: { limit: 40, returned: orderedCandidates.length, saturated: orderedCandidates.length >= 40 },
      omissions: { count: omitted.size, paths: [...omitted].slice(0, 20).map(([path, reason]) => ({ path, reason })) },
      results,
      answerability: {
        status: semantic.status !== "ready" ? "not_assessed" : weakLeadCount > 0 && answerBearingCount === 0 ? "weak_leads_only" : "answer_bearing",
        answer_bearing_count: answerBearingCount,
        weak_lead_count: weakLeadCount,
        signals: semantic.status === "ready"
          ? { rerank: MIN_SEMANTIC_RERANK_SCORE, vector: MIN_SEMANTIC_VECTOR_SCORE, vector_rescue_rerank: MIN_VECTOR_RESCUE_RERANK_SCORE }
          : undefined,
        low_rerank_weak: lowRerankWeak,
        weak_vector_weak: weakVectorWeak,
        max_rerank_score: maxRerankScore,
      },
    };
  } finally {
    try {
      if (snapshot) db.exec("ROLLBACK");
    } finally {
      db.close();
      try { await options.llm?.dispose?.(); } catch {}
    }
    try {
      admitted.filesystem.assertCurrent();
    } catch {
      pendingS1CacheRows = [];
      return docsAdmissionUnavailable();
    }
    if (pendingS1CacheRows.length > 0) {
      persistS1CacheRows(dbPath, pendingS1CacheRows);
    }
  }
}
