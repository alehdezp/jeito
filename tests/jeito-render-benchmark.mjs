// Isolated synthetic replay; no agents, providers or terminal sessions are started.
// Run from the repo root: node --experimental-strip-types tests/jeito-render-benchmark.mjs
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { DENSITIES, ROLE_THEME, SCENARIOS, TOOL_CASES, createCatalogCard, renderCatalogCase, scenarioAvailable, setDensity } from './jeito-ui-catalog.mjs';

const digest = createHash('sha256');
let cases = 0;
for (const width of [56, 88, 120]) for (const density of DENSITIES) {
  for (const item of TOOL_CASES) for (const scenario of SCENARIOS) {
    if (!scenarioAvailable(item, scenario)) continue;
    digest.update(JSON.stringify([item.tool, scenario, width, density, renderCatalogCase(item, scenario, density, width, ROLE_THEME)]));
    cases++;
  }
}

const samples = [];
for (const tool of ['read', 'bash', 'tools', 'web_search', 'job-done']) {
  const item = TOOL_CASES.find(item => item.tool === tool);
  for (const density of DENSITIES) {
    setDensity(density);
    const cards = Array.from({ length: 64 }, () => createCatalogCard(item, 'overflow', 120, ROLE_THEME));
    for (const card of cards) card.render(120);
    const start = process.cpuUsage();
    for (let frame = 0; frame < 10; frame++) for (const card of cards) card.render(120);
    const cpu = process.cpuUsage(start);
    samples.push({ tool, density, cards: cards.length, cpu_ms_per_frame: (cpu.user + cpu.system) / 10000 });
  }
}
const result = { gallery_cases: cases, gallery_sha256: digest.digest('hex'), samples };
const [output, baseline] = process.argv.slice(2);
if (baseline) {
  const before = JSON.parse(readFileSync(baseline, 'utf8'));
  if (before.gallery_sha256 !== result.gallery_sha256) throw new Error('Rendered gallery differs from baseline');
  result.output_matches_baseline = true;
}
if (output) writeFileSync(output, JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result, null, 2));
