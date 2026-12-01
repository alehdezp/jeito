import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cosineSimilarity, decodeVectorBlob, encodeVectorBlob, openDocsDatabase } from "../src/core/docs-engine.ts";

function memory(t) {
  const db = openDocsDatabase(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE records (id INTEGER PRIMARY KEY, body TEXT)");
  return db;
}

test("owned node:sqlite docs database preserves bindings, plain rows and busy_timeout", t => {
  const db = memory(t);
  assert.deepEqual(db.prepare("INSERT INTO records VALUES (?, ?)").run(1, "source"), { changes: 1, lastInsertRowid: 1 });
  assert.deepEqual(db.prepare("SELECT * FROM records WHERE id = ?").get(1), { id: 1, body: "source" });
  assert.deepEqual(db.prepare("SELECT * FROM records").all(), [{ id: 1, body: "source" }]);
  assert.equal(db.prepare("SELECT * FROM records WHERE id = ?").get(2), undefined);
  assert.equal(db.prepare("PRAGMA busy_timeout").get().timeout, 5000);
});

test("transactions preserve outer work across a caught nested rollback", t => {
  const db = memory(t);
  const failure = new Error("nested failure");
  const inner = db.transaction(() => {
    db.prepare("INSERT INTO records VALUES (?, ?)").run(2, "rolled back");
    throw failure;
  });
  const outer = db.transaction(function (id) {
    assert.equal(this.owner, "caller");
    db.prepare("INSERT INTO records VALUES (?, ?)").run(id, "outer");
    assert.throws(inner, error => error === failure);
    db.prepare("INSERT INTO records VALUES (?, ?)").run(3, "retained");
    return "committed";
  });
  assert.equal(outer.call({ owner: "caller" }, 1), "committed");
  assert.deepEqual(db.prepare("SELECT id FROM records ORDER BY id").all(), [{ id: 1 }, { id: 3 }]);
  assert.throws(db.transaction(() => {
    db.exec("INSERT INTO records VALUES (4, 'outer rollback')");
    throw failure;
  }), error => error === failure);
  assert.equal(db.prepare("SELECT count(*) AS count FROM records").get().count, 2);
});

test("transactions detect external BEGIN and do not mask SQLite automatic rollback", t => {
  const db = memory(t);
  db.exec("BEGIN");
  db.transaction(() => db.exec("INSERT INTO records VALUES (1, 'nested')"))();
  db.exec("ROLLBACK");
  assert.equal(db.prepare("SELECT count(*) AS count FROM records").get().count, 0);
  db.exec("INSERT INTO records VALUES (1, 'existing')");
  assert.throws(db.transaction(() => {
    db.exec("INSERT INTO records VALUES (2, 'rolled back')");
    db.exec("INSERT OR ROLLBACK INTO records VALUES (1, 'duplicate')");
  }), /UNIQUE constraint failed/);
  assert.deepEqual(db.prepare("SELECT id FROM records").all(), [{ id: 1 }]);
  db.transaction(() => db.exec("INSERT INTO records VALUES (3, 'usable')"))();
});

test("transactions reject promise-returning callbacks before committing", t => {
  const db = memory(t);
  assert.throws(db.transaction(() => {
    db.exec("INSERT INTO records VALUES (1, 'must roll back')");
    return Promise.resolve("not synchronous");
  }), /Transaction function cannot return a promise/);
  assert.equal(db.prepare("SELECT count(*) AS count FROM records").get().count, 0);
});

test("read-only connections read existing data and refuse writes", t => {
  const directory = mkdtempSync(join(tmpdir(), "docs-node-sqlite-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "store.sqlite");
  const writer = openDocsDatabase(path);
  writer.exec("CREATE TABLE records (body TEXT); INSERT INTO records VALUES ('retained')");
  writer.close();
  const reader = openDocsDatabase(path, { readonly: true });
  try {
    assert.deepEqual(reader.prepare("SELECT * FROM records").get(), { body: "retained" });
    assert.throws(() => reader.exec("INSERT INTO records VALUES ('forbidden')"), /readonly|read.only/i);
  } finally {
    reader.close();
  }
  assert.throws(() => openDocsDatabase(join(directory, "absent.sqlite"), { readonly: true }), /open|exist/i);
});

test("Float32Array BLOB vectors round-trip cleanly with exact cosine similarity without sqlite-vec", t => {
  const db = memory(t);
  db.exec("CREATE TABLE vecs (id INTEGER PRIMARY KEY, embedding BLOB NOT NULL)");
  db.prepare("INSERT INTO vecs(id, embedding) VALUES (?, ?)").run(1, encodeVectorBlob([1, 0, 0]));
  db.prepare("INSERT INTO vecs(id, embedding) VALUES (?, ?)").run(2, encodeVectorBlob([0, 1, 0]));
  const rows = db.prepare("SELECT id, embedding FROM vecs ORDER BY id").all();
  const query = new Float32Array([1, 0, 0]);
  const scores = rows.map(r => ({ id: r.id, sim: cosineSimilarity(query, decodeVectorBlob(r.embedding)) }));
  assert.equal(scores[0].sim, 1);
  assert.equal(scores[1].sim, 0);
});
