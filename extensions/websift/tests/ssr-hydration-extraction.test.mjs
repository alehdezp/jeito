import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { dataSidecarPath, readCache, writeCache } from "../src/fetch-cache.ts";
import { extractSsrHydrationDatasets } from "../src/ssr-hydration-extract.ts";

test("websift automatically decodes multi-chunk Next.js __next_f.push SSR table into .md and lossless .data.json sidecar", (t) => {
  const root = mkdtempSync(join(tmpdir(), "websift-ssr-nextf-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const leaderboardRows = [
    { rank: 1, model: "Apex-4.5-Pro", provider: "ApexLab", score: 88.4, pass_rate: 91.2, version: "2026-11" },
    { rank: 2, model: "Vertex-3.2-Ultra", provider: "VertexAI", score: 84.1, pass_rate: 87.5, version: "2026-10" },
    { rank: 3, model: "Helios-2-Max", provider: "Helios", score: 79.8, pass_rate: 82.0, version: "2026-09" },
    { rank: 4, model: "Nimbus-1.5", provider: "Nimbus", score: 74.3, pass_rate: 76.9, version: "2026-08" },
  ];
  const fullFlightLine = `1a:["$","$L1b",null,{"leaderboard":${JSON.stringify(leaderboardRows)}}]\n`;
  // Split mid-JSON across two separate self.__next_f.push([1, "..."]) script tags, just like Next.js App Router streaming!
  const splitAt = Math.floor(fullFlightLine.length / 2);
  const chunk1 = fullFlightLine.slice(0, splitAt);
  const chunk2 = fullFlightLine.slice(splitAt);

  const rawHtml = `<!doctype html>
<html>
  <head><title>Bench Leaderboard</title></head>
  <body>
    <main>
      <h1>Bench Leaderboard</h1>
      <table><thead><tr><th>Rank</th><th>Model</th><th>Score</th></tr></thead><tbody></tbody></table>
    </main>
    <script>self.__next_f=self.__next_f||[];self.__next_f.push([1,${JSON.stringify(chunk1)}]);</script>
    <script>self.__next_f.push([1,${JSON.stringify(chunk2)}]);</script>
  </body>
</html>`;

  // Plain HTML->Markdown extraction rendered an empty table body (the exact P5-web failure!)
  const plainBody = "# Bench Leaderboard\n\n| Rank | Model | Score |\n| --- | --- | --- |\n";

  const datasets = extractSsrHydrationDatasets(rawHtml);
  assert.ok(datasets.length >= 1, "expected extracted dataset from multi-chunk __next_f stream");
  assert.equal(datasets[0].totalRows, 4);
  assert.equal(datasets[0].rows[0].model, "Apex-4.5-Pro");

  const entry = writeCache({
    canonicalUrl: "https://bench.example/leaderboard",
    sourceUrl: "https://bench.example/leaderboard",
    provider: "webclaw",
    fetchMode: "page",
    extract: "llm",
    title: "Bench Leaderboard",
    body: plainBody,
    rawHtml,
  }, root);

  // 1. Returned entry.body AND saved .md cache immediately include the Markdown table!
  assert.match(entry.body, /## Extracted SSR Data \(from page hydration payload\)/);
  assert.match(entry.body, /\| 1 \| Apex-4\.5-Pro \| ApexLab \| 88\.4 \| 91\.2 \| 2026-11 \|/);
  assert.match(entry.body, /Vertex-3\.2-Ultra/);
  assert.match(entry.body, /Helios-2-Max/);

  const savedMd = readFileSync(entry.path, "utf8");
  assert.match(savedMd, /## Extracted SSR Data \(from page hydration payload\)/);
  assert.match(savedMd, /Apex-4\.5-Pro/);

  // 2. Lossless .data.json sidecar saved right beside .md cache path!
  const sidecarData = dataSidecarPath(entry.path);
  assert.ok(existsSync(sidecarData), `expected .data.json sidecar at ${sidecarData}`);
  const parsedSidecar = JSON.parse(readFileSync(sidecarData, "utf8"));
  assert.equal(parsedSidecar.datasets[0].totalRows, 4);
  assert.equal(parsedSidecar.datasets[0].rows[0].score, 88.4);

  // 3. Subsequent cache hit reads the enriched Markdown directly with zero re-parsing!
  const cached = readCache("https://bench.example/leaderboard", "llm", root);
  assert.ok(cached);
  assert.match(cached.body, /Apex-4\.5-Pro/);
});

test("websift extracts __NEXT_DATA__ tables when missing from body and skips appending when body already has those rows", (t) => {
  const root = mkdtempSync(join(tmpdir(), "websift-ssr-nextdata-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const nextData = {
    props: {
      pageProps: {
        models: [
          { name: "Solar-7B", version: "1.0", score: 71.2 },
          { name: "Lunar-13B", version: "2.1", score: 78.5 },
          { name: "Nova-70B", version: "3.0", score: 89.9 },
        ],
      },
    },
  };
  const rawHtml = `<!doctype html><html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextData)}</script></body></html>`;

  // Case A: body lacks rows -> appends Extracted SSR Data + saves .data.json
  const entryA = writeCache({
    canonicalUrl: "https://models.example/a",
    sourceUrl: "https://models.example/a",
    provider: "webclaw",
    fetchMode: "page",
    extract: "llm",
    title: "Models A",
    body: "# Models\n\nLoading table...\n",
    rawHtml,
  }, root);
  assert.match(entryA.body, /## Extracted SSR Data \(from page hydration payload\)/);
  assert.match(entryA.body, /Nova-70B/);
  assert.ok(existsSync(dataSidecarPath(entryA.path)));

  // Case B: body already contains the rendered rows -> does NOT duplicate!
  const entryB = writeCache({
    canonicalUrl: "https://models.example/b",
    sourceUrl: "https://models.example/b",
    provider: "webclaw",
    fetchMode: "page",
    extract: "llm",
    title: "Models B",
    body: "# Models\n\n- Solar-7B (71.2)\n- Lunar-13B (78.5)\n- Nova-70B (89.9)\n",
    rawHtml,
  }, root);
  assert.doesNotMatch(entryB.body, /## Extracted SSR Data \(from page hydration payload\)/);
  assert.equal(existsSync(dataSidecarPath(entryB.path)), false);
});
