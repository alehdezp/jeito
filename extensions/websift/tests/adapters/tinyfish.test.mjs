// TinyFish Search is a new HTTP trust boundary: guard payloads, cancellation and quota classification.
import assert from "node:assert/strict";
import test from "node:test";
import { createTinyFishAdapter } from "../../src/adapters/tinyfish.ts";

const intent = { operation: "search", query: "q", kind: "general", depth: "standard", strategy: "single", fallbackOnExplicit: false, count: 10 };
const ctx = { credential: "tinyfish-test-key", timeoutMs: 1000, persist() {} };

test("native metadata and valid leads survive malformed siblings, while malformed envelopes are not zero results", async () => {
  const adapter = createTinyFishAdapter(async () => Response.json({ query: "q", results: [null, { url: "javascript:alert(1)" }, { title: "A", url: "https://example.com", snippet: "lead", position: 3, date: "2026-10-01", site_name: "example.com", metadata: { author: "source" } }], total_results: 3, page: 0, request_id: "request-1" }));
  const results = await adapter.search(intent, ctx);
  assert.equal(results.length, 1);
  assert.equal(results[0].publishedAt, "2026-10-01");
  assert.deepEqual(results[0].tinyfishResult.metadata, { author: "source" });
  assert.equal(results[0].tinyfish.native.request_id, "request-1");
  assert.match(results[0].tinyfish.warnings[0], /skipped 2 malformed/);
  for (const payload of ["not json", "null", "[]", JSON.stringify({ results: "wrong" }), JSON.stringify({ results: [{ url: "not a url" }] })]) {
    const broken = createTinyFishAdapter(async () => new Response(payload));
    await assert.rejects(() => broken.search(intent, ctx), { failureClass: "unavailable" });
  }
});

test("402 is free-allowance quota, 403 is policy, 429 is rate_limited, and all perform exactly one HTTP request", async () => {
  for (const [status, failureClass] of [[400, "invalid_input"], [401, "auth"], [402, "quota"], [403, "policy"], [429, "rate_limited"], [502, "network"]]) {
    let calls = 0;
    const adapter = createTinyFishAdapter(async () => { calls += 1; return new Response("provider failure", { status, headers: { "Retry-After": "2" } }); });
    await assert.rejects(() => adapter.search(intent, ctx), (error) => {
      assert.equal(error.failureClass, failureClass);
      if (status === 402) assert.match(error.advice, /00:00 UTC/);
      if (status === 429) assert.equal(error.retryAfterMs, 2000);
      return true;
    });
    assert.equal(calls, 1);
  }
});

test("pre-cancelled requests cost nothing; active cancellation and the timeout stop the same request", async () => {
  let calls = 0;
  const waiting = createTinyFishAdapter(async (_url, { signal }) => {
    calls += 1;
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new DOMException("request aborted", "AbortError")), { once: true });
    });
  });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(() => waiting.search(intent, { ...ctx, signal: controller.signal }), { failureClass: "aborted" });
  assert.equal(calls, 0);
  const active = new AbortController();
  const pending = waiting.search(intent, { ...ctx, signal: active.signal });
  active.abort();
  await assert.rejects(() => pending, { failureClass: "aborted" });
  await assert.rejects(() => waiting.search(intent, { ...ctx, timeoutMs: 10 }), { failureClass: "timeout" });
  assert.equal(calls, 2);
});
