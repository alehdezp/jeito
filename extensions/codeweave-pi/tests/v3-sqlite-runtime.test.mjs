import assert from "node:assert/strict";
import test from "node:test";

import {
  cosineSimilarity,
  decodeVectorBlob,
  encodeVectorBlob,
  ensureDocsSchema,
  openDocsDatabase,
} from "../src/core/docs-engine.ts";

// Verifies the owned zero-GGUF node:sqlite FTS5 + Float32Array vector runtime works natively
// with zero external SQLite bindings or sqlite-vec / node-llama-cpp dependencies.
test("owned node:sqlite docs runtime opens a database, initializes FTS5 + s1_cache, and queries bm25", () => {
  const db = openDocsDatabase(":memory:");
  try {
    ensureDocsSchema(db);
    const vec = encodeVectorBlob([1, 0, 0, 0]);
    db.prepare(`
      INSERT INTO docs_sections(
        virtual_path, doc_path, selector, title, hierarchy, level, parent,
        start_line, end_line, source_hash, content_hash, authority_role,
        source_url, body, retrieval_text, embedding, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "sections/docs%2Fguide.md@token-refresh%232.md",
      "docs/guide.md",
      "token-refresh#2",
      "Token Refresh",
      "Auth > Token Refresh",
      2,
      null,
      1,
      5,
      "h1",
      "h1",
      "current_authority",
      null,
      "Tokens rotate every 900 seconds.",
      "File: docs/guide.md\n\nTokens rotate every 900 seconds.",
      vec,
      new Date().toISOString(),
    );
    const rows = db.prepare(
      "SELECT rowid, bm25(fts_sections, 3.5, 1.5, 1.0) AS score FROM fts_sections WHERE fts_sections MATCH ?",
    ).all('"token" AND "refresh"');
    assert.equal(rows.length, 1);
    assert.equal(typeof rows[0].score, "number");

    const stored = db.prepare("SELECT embedding FROM docs_sections WHERE id = ?").get(rows[0].rowid);
    const decoded = decodeVectorBlob(stored.embedding);
    assert.ok(decoded instanceof Float32Array);
    assert.equal(decoded.length, 4);
    assert.ok(Math.abs(cosineSimilarity(decoded, new Float32Array([1, 0, 0, 0])) - 1) < 1e-6);

    db.prepare("INSERT INTO s1_cache(cache_key, relevant, authority, negation, updated_at) VALUES (?, ?, ?, ?, ?)").run(
      "k1", 0.91, "current_normative", 0.02, Date.now(),
    );
    const cached = db.prepare("SELECT relevant, authority, negation FROM s1_cache WHERE cache_key = ?").get("k1");
    assert.equal(cached.authority, "current_normative");
    assert.ok(Math.abs(cached.relevant - 0.91) < 1e-6);
  } finally {
    db.close();
  }
});
