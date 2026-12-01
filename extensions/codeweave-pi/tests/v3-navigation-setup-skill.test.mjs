import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

async function skill(name) {
  return readFile(new URL(`../skills/${name}/SKILL.md`, import.meta.url), "utf8");
}

test("navigation setup separates forbidden index maintenance from permitted query inference", async () => {
  const text = await skill("navigation-setup");
  assert.match(text, /never builds or installs runtimes, prepares or repairs indexes, embeds repository nodes, acquires models/);
  assert.match(text, /Policy-permitted query embedding and reranking.*verified semantic lane/);
  assert.doesNotMatch(text, /never build, index, install, embed, call providers/);
  assert.match(text, /complete source rows[\s\S]{0,220}whole-file hash|live-row certification|hash-certified/i);
  assert.match(text, /npm run nav:prepare/);
  assert.match(text, /Graphify|code-review-graph|QMD|pi-nav/);
  assert.doesNotMatch(text, /Semble.*recommended|Codanna.*recommended/i);
});

test("navigation setup skill captures provider gates and artifact ownership", async () => {
  const text = await skill("navigation-setup");
  assert.match(text, /VOYAGE_API_KEY|OPENAI_API_KEY|provider/i);
  assert.match(text, /\.pi\/navigation/);
  assert.match(text, /rollback|audit/i);
  assert.match(text, /Graphify cross-domain maps are retired[\s\S]{0,200}refused/);
  assert.doesNotMatch(text, /freshen only `docs` or `graph`|Local Graphify update/);
  assert.match(text, /layers over Git rules; it does not replace them/);
  assert.doesNotMatch(text, /replaces Git ignore sources|suppresses Git ignore sources|replaces rather than merges/);
});

test("setup and onboarding use real Core-only checks rather than implicit model provisioning", async () => {
  for (const name of ["navigation-setup", "deep-navigation-onboard"]) {
    const text = await skill(name);
    assert.match(text, /node scripts\/pi-nav-build\.mjs check-core --json/);
    assert.doesNotMatch(text, /npm run pi-nav-build\.mjs/);
    assert.match(text, /Policy-permitted query embedding and reranking.*verified semantic lane/);
    assert.doesNotMatch(text, /never build, index, install, embed, call providers/);
  }
  const onboard = await skill("deep-navigation-onboard");
  assert.match(onboard, /nav:provision -- --verify-only/);
  assert.match(onboard, /omitting both flags is not verification mode/);
  assert.doesNotMatch(onboard, /Stop Pi before any provisioning step/);
});

test("setup offers the implemented explicit Core refresh without implying recovery or deployment", async () => {
  const text = await skill("navigation-setup");
  assert.match(text, /`\/navigation-setup` is a read-only asset-status command, not a project configurator/);
  assert.match(text, /After explicit approval, verify that the selected installed package contains the current `code` action/);
  assert.match(text, /npm run nav:freshen -- code --path \/absolute\/project --json/);
  assert.match(text, /absent\/empty store or a compatible ready store, including when automatic preparation is off/);
  assert.match(text, /Hard disables and root\/scope restrictions still apply/);
  assert.match(text, /`nav:prepare` remains Docs preparation, not a Core refresh/);
  assert.match(text, /Failed, building, foreign or incompatible Core stores are refused, not recovered/);
  assert.match(text, /recovery requires a separate decision/);
  assert.match(text, /private operator proof do not establish which version the host loaded/);
  assert.doesNotMatch(text, /current `nav:freshen` actions do not prepare Core|manual Core action remains a proposal/);
  assert.match(text, /building marker does not establish a live worker or interruption/);
  const entrypoint = await readFile(new URL("../index.ts", import.meta.url), "utf8");
  assert.match(entrypoint, /\/navigation-setup reports asset status only; use \/skill:navigation-setup for explicit setup guidance/);
  assert.doesNotMatch(entrypoint, /Run \/navigation-setup to configure it explicitly/);
});
