import assert from "node:assert/strict";
import test from "node:test";
import { indexedGraphEvidence } from "../src/core/navigation-clean.ts";

test("shared indexed adapter keeps invocation targets unverified without relabeling ordinary references", () => {
  const node = (id, name) => ({ id, name, qualifiedName: name, kind: "function", filePath: "a.ts", startLine: 1, endLine: 1 });
  const nodes = [node("a", "A"), node("b", "B")];
  const record = indexedGraphEvidence({ corpusAdmission: { files: ["a.ts"] }, structured: { data: {
    nodes, candidates: [], roots: ["a"], analysis: { scope: "project", indexedRunId: "99999999-9999-4999-8999-999999999999", indexedStatusDigest: "b".repeat(64) },
    edges: [
      { id: 1, source: "a", target: "b", kind: "calls", targetBinding: "unverified" },
      { id: 2, source: "a", target: "b", kind: "references", functionReference: true },
      { id: 3, source: "a", target: "b", kind: "references" },
      { id: 4, source: "a", target: "b", kind: "calls", targetBinding: "verified" },
    ],
  } } });
  assert.deepEqual(record.edges.map(edge => edge.targetBinding), ["unverified", "unverified", undefined, "unverified"]);
  assert.equal("targetBinding" in record.edges[2], false);
  assert.match(record.project_navigation.evidence_basis, /declaration candidates; binding unverified/);
});
