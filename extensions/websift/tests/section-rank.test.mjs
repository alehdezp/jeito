// Decision protected: local query ranking preserves Markdown structure, exact locators, size bounds, heading weight, and true-absence behavior.
// Unit proof for the query-guided section ranker (Tier 1 of the web_fetch query contract).
// Splitter: fence awareness, paragraph sub-splitting, root preamble, list-item labels.
// Ranker: heading weighting, relevance floor, not-found contract.
import assert from "node:assert/strict";
import test from "node:test";
import { headingNav, MAX_ATOMIC_TABLE_LINES, queryDocuments, querySections, rankSnippets, snippetBlockText, splitRankedUnits, SUB_CHARS, WEAK_SCORE_FLOOR } from "../src/section-rank.ts";

test("heading-looking lines inside code fences do not split sections", () => {
  const body = "# Title\n\n## Real heading\n\n```sh\n# not a heading\nnpm install -g tool\n```\n\nafter the fence\n";
  const rank = querySections(body, "npm install");
  const fake = rank.sections.find((s) => s.heading === "not a heading");
  assert.equal(fake, undefined, "fence content must stay inside the enclosing section");
  assert.ok(rank.sections.some((s) => s.text.includes("npm install -g tool")));
});

test("content before the first heading ranks as the root unit", () => {
  const body = "prime meridian nickname text lives here\n\n## Landslides\n\nnothing relevant\n";
  const rank = querySections(body, "prime meridian");
  assert.equal(rank.sections[0].heading, "");
  assert.match(rank.sections[0].text, /prime meridian nickname/);
});

test("oversized sections sub-split at paragraph boundaries with exact line ranges", () => {
  const longPara = "para-one ".repeat(SUB_CHARS);
  const body = `# Title\n\n## Big\n\n${longPara}\n\n## Needle\n\nneedle text here`;
  const rank = querySections(body, "needle");
  const hit = rank.sections.find((s) => s.heading === "Needle");
  assert.ok(hit, `"Needle" must rank in top-3, got ${rank.sections.map((s) => `"${s.heading}"`).join(", ")}`);
  // Heading at line 7; body spans the separator blank line and the content line.
  assert.equal(hit.startLine, 8);
  assert.equal(hit.endLine, 9);
  assert.equal(hit.text, "needle text here");
  assert.ok(rank.sections.every((s) => s.text.length <= SUB_CHARS + 80), "every ranked unit respects the size cap");
});

test("list items under a heading split into separate units with first-line labels", () => {
  const pad = " with plenty of surrounding detail and context words ".repeat(50);
  const body = `## Top Comments\n\n- Lots of people are talking about Graphify${pad}\n\n- Hey man, I am the creator of GitNexus${pad}\n\n- Graphify is not capable of handling large repos${pad}\n`;
  const rank = querySections(body, "gitnexus creator");
  assert.equal(rank.sections[0].heading.startsWith("- Hey man"), true, `expected the GitNexus comment unit, got "${rank.sections[0].heading}"`);
  assert.match(rank.sections[0].text, /creator of GitNexus/);
});

test("heading tokens weigh more than equal body tokens", () => {
  const body = "# Title\n\n## install\n\nnothing relevant here installs not at all anywhere else\n\n## Other\n\ninstall nothing relevant here installs not at all anywhere\n";
  const rank = querySections(body, "install");
  assert.equal(rank.sections[0].heading, "install", "the heading-weighted unit must outrank the body-only match");
});

test("headingNav lists levels 1-3 outside fences with exact line numbers", () => {
  const body = "# Title\n\n## Real heading\n\n```md\n# not a nav heading\n```\n\n### Sub heading\n\n#### Deep heading (excluded)\n";
  const nav = headingNav(body);
  assert.deepEqual(nav, [
    { level: 1, text: "Title", line: 1 },
    { level: 2, text: "Real heading", line: 3 },
    { level: 3, text: "Sub heading", line: 9 },
  ]);
});

test("queries the page does not cover return notFound with an empty section list", () => {
  const rank = querySections("# A\n\n## B\n\napple banana\n", "quantum entanglement");
  assert.equal(rank.notFound, true);
  assert.equal(rank.sections.length, 0);
});

test("blank query scores zero and returns notFound", () => {
  const rank = querySections("# A\n\n## B\n\napple banana\n", "   ");
  assert.equal(rank.notFound, true);
});

test("queryDocuments ranks one shared corpus and preserves source-local line ranges", () => {
  const rank = queryDocuments([
    { id: "tool", body: "# Tool\n\n## Lock recovery\n\nledger partition reify fact TOOL_FACT\n\n## Noise\n\ninstall install install\n" },
    { id: "changelog", body: "# Changes\n\n## Reconnect fix\n\nwisp handshake reconnect fact CHANGE_FACT\n" },
    { id: "unrelated", body: "# Other\n\ncoffee astronomy only\n" },
  ], "ledger partition reconnect wisp", 5);
  assert.deepEqual(new Set(rank.sections.map((section) => section.documentId)), new Set(["tool", "changelog"]));
  assert.equal(rank.sections.some((section) => section.documentId === "unrelated"), false, "zero-score pages are navigation-only, never evidence");
  const tool = rank.sections.find((section) => section.documentId === "tool");
  const change = rank.sections.find((section) => section.documentId === "changelog");
  assert.match(tool.text, /TOOL_FACT/);
  assert.match(change.text, /CHANGE_FACT/);
  assert.equal(tool.startLine, 4, "line ranges remain local to the source document");
  assert.equal(rank.notFound, false);
  assert.equal(rank.documentCount, 3);
});

test("splitRankedUnits preserves fence-safe sub-splitting and exact 1-based line ranges across large code blocks", () => {
  const codeLines = Array.from({ length: 45 }, (_, i) => `# comment line ${i + 1}: const step_${i + 1} = "${"x".repeat(45)}";`);
  const body = [
    "# Guide",
    "",
    "## Large Code Section",
    "",
    "Intro prose mentioning setup.",
    "",
    "```ts",
    ...codeLines,
    "```",
    "",
    "## After Code",
    "",
    "Final verification paragraph.",
  ].join("\n");
  const bodyLines = body.split("\n");
  const units = splitRankedUnits(body);
  assert.ok(units.length >= 3, `expected large code section to sub-split, got ${units.length} units`);
  // None of the `# comment line ...` lines inside the fence may become headings.
  assert.equal(units.some((u) => u.heading.startsWith("comment line")), false);
  // Every unit's startLine..endLine must slice back to the exact original lines.
  for (const unit of units) {
    const sliced = bodyLines.slice(unit.startLine - 1, unit.endLine).join("\n").trim();
    assert.equal(unit.text, sliced, `unit "${unit.heading}" lines ${unit.startLine}-${unit.endLine} must match exact source lines`);
  }
  const after = units.find((u) => u.heading === "After Code");
  assert.ok(after);
  assert.equal(bodyLines[after.startLine - 1], "");
  assert.equal(bodyLines[after.endLine - 1], "Final verification paragraph.");
});

test("CamelCase, acronym, digit, and snake_case sub-tokenization connects identifiers and prose", () => {
  const body = [
    "# API Reference",
    "",
    "## Server Implementation",
    "",
    "```ts",
    "export class HTTPServer2 {",
    "  async oauth2_refresh_token(grant: string) { return grant; }",
    "}",
    "```",
    "",
    "## Unrelated Notes",
    "",
    "1. First unrelated bullet.",
    "2. Second unrelated bullet mentioning nothing about networking.",
    "",
    "## Prose Overview",
    "",
    "This guide explains how an HTTP server handles an OAuth 2 refresh token lifecycle.",
  ].join("\n");

  // Prose query hits code identifier HTTPServer2 and prose overview.
  const fromProse = querySections(body, "http server", 3);
  assert.equal(fromProse.notFound, false);
  assert.ok(fromProse.sections.some((s) => s.heading === "Server Implementation"), "prose query must match CamelCase/acronym identifier HTTPServer2");
  assert.ok(fromProse.sections.some((s) => s.heading === "Prose Overview"));

  // Identifier query hits BOTH the exact identifier section (ranked #1 via compound token) and prose.
  const fromIdent = querySections(body, "HTTPServer2", 3);
  assert.equal(fromIdent.notFound, false);
  assert.equal(fromIdent.sections[0].heading, "Server Implementation", "exact compound identifier must rank #1");
  assert.ok(fromIdent.sections.some((s) => s.heading === "Prose Overview"), "sub-tokens of HTTPServer2 must also match prose");
  // Lone stray digit "2" in Unrelated Notes must NOT match HTTPServer2.
  assert.equal(fromIdent.sections.some((s) => s.heading === "Unrelated Notes"), false);

  // Snake-case + digit identifier query hits prose "OAuth 2 refresh token" and code.
  const fromSnake = querySections(body, "oauth2_refresh_token", 3);
  assert.equal(fromSnake.notFound, false);
  assert.ok(fromSnake.sections.some((s) => s.heading === "Server Implementation"));
  assert.ok(fromSnake.sections.some((s) => s.heading === "Prose Overview"));
});

test("per-field BM25F normalizes heading, hierarchy, prose, and code_fence independently", () => {
  const fillerCodeLines = Array.from({ length: 25 }, (_, i) => `const filler_${i} = ${i};`).join("\n");
  const body = [
    "# Platform",
    "",
    "## Authentication",
    "",
    "General auth notes.",
    "",
    "### Timeout",
    "",
    "Session expiration settings are documented below.",
    "",
    "## Storage",
    "",
    "General disk notes.",
    "",
    "### Timeout",
    "",
    "Disk flush settings are documented below.",
    "",
    "## Prose vs Code",
    "",
    "The retry backoff policy uses jitter.",
    "",
    "```js",
    fillerCodeLines,
    "```",
    "",
    "## Code Only",
    "",
    "Unrelated description text here.",
    "",
    "```js",
    "// The retry backoff policy uses jitter.",
    fillerCodeLines,
    "```",
  ].join("\n");

  // Hierarchy disambiguates identically named child headings.
  const nested = querySections(body, "authentication timeout", 3);
  assert.equal(nested.sections[0].heading, "Timeout");
  assert.match(nested.sections[0].text, /Session expiration/);

  // Same total length and same tf=1, but prose (w=1.0, b=0.50) outranks code_fence (w=0.75, b=0.70)
  // and unrelated code length never inflates prose length normalization.
  const fieldRank = querySections(body, "retry backoff policy jitter", 3);
  assert.equal(fieldRank.sections[0].heading, "Prose vs Code");
  assert.equal(fieldRank.sections[1].heading, "Code Only");
  assert.ok(fieldRank.sections[0].score > fieldRank.sections[1].score);
  assert.ok(fieldRank.topScore >= WEAK_SCORE_FLOOR);
});
test("exact phrase and tight-span proximity boost outranks scattered term mentions", () => {
  const fillerLine = "Background telemetry operational metadata and routine pipeline diagnostics.";
  const scatteredLines = [
    "First we validate the token structure during request ingress.",
    ...Array.from({ length: 12 }, () => fillerLine),
    "Later a background worker schedules a refresh pass for active sessions.",
    ...Array.from({ length: 12 }, () => fillerLine),
    "Finally the socket enforces a timeout guard when upstream stalls.",
  ].join("\n");
  const adjacentLines = [
    ...Array.from({ length: 12 }, () => fillerLine),
    "Configure the token refresh timeout to 30 seconds for strict expiry.",
    ...Array.from({ length: 12 }, () => fillerLine),
  ].join("\n");

  const body = [
    "# Operations",
    "",
    "## Scattered Notes",
    "",
    scatteredLines,
    "",
    "## Direct Configuration",
    "",
    adjacentLines,
    "",
    "## Other",
    "",
    "Completely unrelated appendix material about billing invoices.",
  ].join("\n");

  const rank = querySections(body, "token refresh timeout", 3);
  assert.equal(rank.sections[0].heading, "Direct Configuration", "exact adjacent phrase must strongly outrank scattered mentions");
  assert.ok(rank.sections[0].score > rank.sections[1].score * 1.15, `expected clear proximity boost, got ${rank.sections[0].score.toFixed(2)} vs ${rank.sections[1].score.toFixed(2)}`);

  // rankSnippets also highlights the exact phrase line.
  const snips = rankSnippets(body, "token refresh timeout", 2);
  assert.equal(snips.snippets[0].heading, "Direct Configuration");
  assert.match(snips.snippets[0].context.find((c) => c.line === snips.snippets[0].matchLine).text, /token refresh timeout/);
});

test("tilde code fences and root-level fences before the first heading are preserved", () => {
  const body = [
    "~~~bash",
    "# not a markdown heading",
    "curl https://api.example.com/v2/health",
    "~~~",
    "",
    "## Real Section",
    "",
    "Other content.",
  ].join("\n");
  const nav = headingNav(body);
  assert.deepEqual(nav, [{ level: 2, text: "Real Section", line: 6 }]);
  const units = splitRankedUnits(body);
  assert.equal(units[0].heading, "");
  assert.equal(units[0].startLine, 1);
  assert.match(units[0].text, /curl https:\/\/api\.example\.com/);
});

test("RFC ASCII tables (<=60L atomic & >60L row-split with mid-table page break) and numbered RFC headings stay intact with headers", () => {
  assert.equal(MAX_ATOMIC_TABLE_LINES, 60);
  const rfcTable3 = [
    "   +=============+======================+=======+======+=============+",
    "   | Type        | Frame Type Name      | Def.  | Pkts | Spec        |",
    "   +=============+======================+=======+======+=============+",
    "   | 0x00        | PADDING              | Sec.  | IH01 | NP          |",
    "   |             |                      | 19.1  |      |             |",
    "   +-------------+----------------------+-------+------+-------------+",
    "   | 0x19        | RETIRE_CONNECTION_ID | Sec.  | __01 |             |",
    "   |             |                      | 19.16 |      |             |",
    "   +-------------+----------------------+-------+------+-------------+",
    "   | 0x1a        | PATH_CHALLENGE       | Sec.  | __01 | P           |",
    "   |             |                      | 19.17 |      |             |",
    "   +-------------+----------------------+-------+------+-------------+",
    "   | 0x1b        | PATH_RESPONSE        | Sec.  | ___1 | P           |",
    "   |             |                      | 19.18 |      |             |",
    "   +-------------+----------------------+-------+------+-------------+",
    "",
    "                          Table 3: Frame Types",
  ];
  const hugeTable = [
    "   +========+==========================+=============+",
    "   | Code   | Transport Error Name     | Description |",
    "   +========+==========================+=============+",
  ];
  for (let i = 0; i < 30; i++) {
    if (i === 15) {
      hugeTable.push(
        "",
        "Iyengar & Thomson            Standards Track                  [Page 142]",
        "\f",
        "RFC 9000                          QUIC                          May 2021",
        "",
        "   +--------+--------------------------+-------------+",
      );
    }
    const name = i === 27 ? "CRYPTO_BUFFER_EXCEEDED" : `TRANSPORT_ERR_${i}`;
    hugeTable.push(
      `   | 0x${i.toString(16).padStart(2, "0")}   | ${name.padEnd(24)} | Error #${String(i).padEnd(4)} |`,
      `   |        |                          | detail row  |`,
      "   +--------+--------------------------+-------------+",
    );
  }
  hugeTable.push("", "                    Table 7: Transport Error Codes");

  const body = [
    "Table of Contents",
    "",
    "   12.  Streams and Frames . . . . . . . . . . . . . . . . 44",
    "   12.5.  Frames and Frame Types . . . . . . . . . . . . . 48",
    "",
    "12.  Streams and Frames",
    "",
    "   Introductory transport text.",
    "",
    "12.5.  Frames and Frame Types",
    "",
    "   Frame packet applicability summary. ".repeat(40).trim(),
    "",
    ...rfcTable3,
    "",
    "20.1.  Transport Error Codes",
    "",
    ...hugeTable,
  ].join("\n");

  // TOC dot-leader lines must NOT become headings; real RFC numbered sections MUST.
  const nav = headingNav(body);
  assert.deepEqual(
    nav.map((h) => h.text),
    ["12. Streams and Frames", "12.5. Frames and Frame Types", "20.1. Transport Error Codes"],
  );

  // Exact 1-based line-range invariant still holds on every unit (including split >60L table chunks).
  const bodyLines = body.split("\n");
  const units = splitRankedUnits(body);
  for (const u of units) {
    assert.equal(u.text, bodyLines.slice(u.startLine - 1, u.endLine).join("\n").trim());
  }

  // Medium <=60L RFC Table 3 stays 100% atomic in 1 unit AND rankSnippets returns the WHOLE table (header + all rows + caption).
  const t3Units = units.filter((u) => u.text.includes("PATH_CHALLENGE") || u.text.includes("PADDING"));
  assert.equal(t3Units.length, 1);
  const t3Snip = rankSnippets(body, "PATH_CHALLENGE", 2).snippets[0];
  const t3Text = snippetBlockText(t3Snip, 0);
  assert.match(t3Text, /\| Type\s+\| Frame Type Name/);
  assert.match(t3Text, /0x00\s+\| PADDING/);
  assert.match(t3Text, /0x1a\s+\| PATH_CHALLENGE\s+\| Sec\.\s+\| __01/);
  assert.match(t3Text, /0x1b\s+\| PATH_RESPONSE\s+\| Sec\.\s+\| ___1/);
  assert.match(t3Text, /Table 3: Frame Types/);

  // Oversized >60L RFC Table 7 splits at row boundaries with tableHeader attached on continuation chunk,
  // and rankSnippets preserves header rows + "..." gap + matched wrapped row.
  const errUnit = units.find((u) => u.text.includes("CRYPTO_BUFFER_EXCEEDED"));
  assert.ok(errUnit?.tableHeader, "continuation chunk of >60L table must carry tableHeader");
  assert.match(errUnit.tableHeader, /\| Code\s+\| Transport Error Name/);
  const errSnip = rankSnippets(body, "CRYPTO_BUFFER_EXCEEDED", 2).snippets[0];
  const errText = snippetBlockText(errSnip, 0);
  assert.match(errText, /\| Code\s+\| Transport Error Name/);
  assert.match(errText, /\n  \.\.\.\n/);
  assert.match(errText, /CRYPTO_BUFFER_EXCEEDED/);
});

test("rankSnippets preserves complete compact Q&A reply blocks past attribution bylines without chopping 1-line answers", () => {
  const body = [
    "# Forum Thread: Window Capture Exclusion",
    "",
    "## Accepted Reply on Capture Exclusion",
    "",
    "Question recap about window exclusion state during full-display capture.",
    "",
    "Answered by Platform Engineer",
    "",
    "At this time there are no public APIs for preventing full-display capture.",
  ].join("\n");
  const rank = rankSnippets(body, "window exclusion full-display capture", 2);
  assert.equal(rank.notFound, false);
  const rendered = snippetBlockText(rank.snippets[0], 0);
  assert.match(rendered, /Answered by Platform Engineer/);
  assert.match(rendered, /no public APIs for preventing full-display capture/);
});
