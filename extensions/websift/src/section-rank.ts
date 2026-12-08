// Query-guided section ranking (Tier 1 of the web_fetch query contract; ADR-002.003):
// fence-safe section & sub-unit splitting, identifier sub-tokenization, Robertson true
// per-field BM25F (heading / hierarchy / prose / code_fence), and exact-phrase / tight-span
// proximity boosting. Zero dependencies, deterministic, ~1-3ms on a 60K-char page.
// Design notes:
// - SUB_CHARS keeps every ranked unit <= 2,000 raw chars so top-N stays ~0.5K tokens per
//   unit and long sections cannot bury relevant passages.
// - notFound is score === 0 after BOTH the exact pass and a stemmed retry pass: measured
//   true absence scores exactly 0.0 on every page size. The stemmed retry runs only when
//   the exact pass found nothing, never changing primary rankings.
// - Robertson BM25F normalizes each field by its own conditional non-empty average length
//   before combining pseudo-term-frequencies under shared K1 saturation, keeping
//   WEAK_SCORE_FLOOR = 2.0 calibrated across doc, forum, and code-heavy pages.
import { estimateTokens, matchNumberedSpecHeading } from "./fetch-cache.ts";

export const SUB_CHARS = 2_400; // max raw chars per ranked unit (atomic tables & code fences stay intact)
export const MAX_ATOMIC_TABLE_LINES = 60; // keep <=60-line Markdown/ASCII tables intact in one unit
export const TOP_N = 3; // default ranked sections; callers may pass 1-5
export const TOP_N_MAX = 5;
/** Single-URL rescue threshold (ADR-002.003/002.005): a page over 5K with query_terms
 *  whose best score is below this floor is "insignificant or really low value" — the
 *  deterministic verdict stays visible, and automatic rescue may fire. Calibrated band
 *  (novel-corpus eval): strong answers >= 3.6, weak/vague <= 2.4; 2.0 is the owner-
 *  accepted floor. */
export const WEAK_SCORE_FLOOR = 2.0;
/** Calibrated strong lexical match floor: scores >= 3.6 carry direct verbatim answers. */
export const STRONG_SCORE_FLOOR = 3.6;
const K1 = 1.5;
const FIELD_WEIGHTS = {
  heading: 3.2,
  hierarchy: 1.2,
  prose: 1.0,
  code: 0.75,
} as const;
const FIELD_B = {
  heading: 0.30,
  hierarchy: 0.30,
  prose: 0.50,
  code: 0.70,
} as const;
const SINGLE_DIGIT_QUERY_WEIGHT = 0.35;
const PROXIMITY_TOP_CANDIDATES = 20;
const EXACT_PHRASE_BOOST = 1.35;
const STOP = new Set("a an and are as at be by for from has have i in is it its of on or that the this to was were will with you your we our".split(" "));

export type ChromeKind = "appendix" | "nav" | "banner" | null;

export interface SplitUnit {
  heading: string; // heading text, or first-line label for list-item chunks; "" for root preamble
  sectionHeading?: string; // enclosing Markdown heading when a list-item chunk has a first-line label
  headingLine: number; // 1-based body-relative line of the enclosing heading (or startLine when none/sub-chunk)
  startLine: number; // 1-based, inclusive, first body line (body-relative; printers add bodyStartLine-1)
  endLine: number; // 1-based, inclusive
  text: string; // raw trimmed body bytes
  chrome: ChromeKind; // deterministic boilerplate classification; never alters cached file bytes
  tableHeader?: string; // attached header rows+border when a >60-line table is split across chunks
  tableHeaderStartLine?: number; // 1-based body-relative start line of tableHeader
  tableHeaderEndLine?: number; // 1-based body-relative end line of tableHeader
  tableOriginLine?: number; // 1-based body-relative start line of enclosing split table
  tableCaption?: string; // optional "Table N: ..." caption attached to a table unit
}

export interface RankedSection extends SplitUnit {
  score: number;
}

export interface SectionSelection {
  selected: RankedSection[];
  omitted: SplitUnit[];
  allUnits: SplitUnit[];
  topScore: number;
  notFound: boolean;
  substantiveCount: number;
}
export interface QueryRank {
  sections: RankedSection[];
  pageTokens: number;
  topScore: number;
  notFound: boolean;
  unitCount: number; // total ranked units on the page (for the "top-N of M units" header)
}

export interface SnippetContextLine { line: number; text: string }
export interface RankedSnippet {
  heading: string;      // enclosing heading text ("" for root preamble; "(label)" style for list chunks)
  headingLine: number;  // 1-based body-relative line of the heading (or section start when none)
  startLine: number;    // 1-based, inclusive, first body line (printers add bodyStartLine-1)
  endLine: number;      // 1-based, inclusive
  matchLine: number;    // 1-based, inclusive, best-matching line inside the section
  score: number;
  context: SnippetContextLine[]; // the match line plus up to 3 lines above/below, clamped to the section
}

export interface SnippetRank {
  snippets: RankedSnippet[];
  topScore: number;
  notFound: boolean;    // true when the query shares no meaningful term with any unit
  unitCount: number;
}

export interface QueryDocument { id: string; body: string }
export interface RankedDocumentSection extends RankedSection { documentId: string }
export interface DocumentQueryRank extends Omit<QueryRank, "sections"> {
  sections: RankedDocumentSection[];
  documentCount: number;
}

export interface NavHeading { level: number; text: string; line: number }

interface Unit {
  heading: string;
  sectionHeading?: string;
  headingLine: number;
  hierarchy: string[];
  startLine: number;
  endLine: number;
  lines: string[];
  lineInCode: boolean[];
  chrome: ChromeKind;
  documentId?: string;
  tableHeader?: string;
  tableHeaderStartLine?: number;
  tableHeaderEndLine?: number;
  tableOriginLine?: number;
  tableCaption?: string;
}

interface FenceState {
  char: "`" | "~";
  len: number;
}

function matchFenceOpen(line: string): FenceState | null {
  const m = line.match(/^\s*(`{3,}|~{3,})/);
  if (!m) return null;
  const run = m[1]!;
  return { char: run[0] as "`" | "~", len: run.length };
}

function isFenceClose(line: string, fence: FenceState): boolean {
  const m = line.match(/^\s*(`{3,}|~{3,})\s*$/);
  if (!m) return false;
  const run = m[1]!;
  return run[0] === fence.char && run.length >= fence.len;
}

function isSetextCandidateLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (/^#{1,6}\s+/.test(line)) return false;
  if (/^\s*(?:[-*+]\s+|\d+\.\s+)/.test(line)) return false;
  if (/^\s*>/.test(line)) return false;
  if (/^\s*\|/.test(line)) return false;
  if (isAsciiTableBorderLine(line)) return false;
  if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) return false;
  return true;
}

function matchSetextUnderline(line: string | undefined): 1 | 2 | null {
  if (line === undefined) return null;
  const m = line.match(/^\s{0,3}(=+|-+)\s*$/);
  if (!m) return null;
  return m[1]![0] === "=" ? 1 : 2;
}

const TABLE_CAPTION_RE = /^\s*Table\s+\d+[A-Za-z0-9.-]*\s*[:.—–-]\s*\S/i;
const RFC_PAGE_FOOTER_RE = /\[Page\s+\d+\]\s*$/;
const RFC_PAGE_HEADER_RE = /^(?:RFC\s+\d+|Internet-Draft)\b/i;

function isAsciiTableBorderLine(line: string): boolean {
  return /^\s*\+(?:[-=]{2,}\+)+\s*$/.test(line);
}

function isAsciiTableHeaderBorderLine(line: string): boolean {
  return /^\s*\+(?:={2,}\+)+\s*$/.test(line);
}

function isRfcPageBreakLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (line.includes("\f")) return true;
  if (RFC_PAGE_FOOTER_RE.test(trimmed)) return true;
  if (RFC_PAGE_HEADER_RE.test(trimmed)) return true;
  return false;
}

function hasRfcPageMarker(line: string): boolean {
  const trimmed = line.trim();
  return line.includes("\f") || RFC_PAGE_FOOTER_RE.test(trimmed) || RFC_PAGE_HEADER_RE.test(trimmed);
}

function findAsciiTableResume(lines: string[], lineInCode: boolean[], idx: number): number {
  let sawMarker = false;
  const limit = Math.min(lines.length, idx + 10);
  for (let j = idx; j < limit; j++) {
    if (lineInCode[j]) return -1;
    const candidate = lines[j]!;
    if (isAsciiTableBorderLine(candidate) || isPipeFramedRow(candidate)) {
      return sawMarker ? j : -1;
    }
    if (!isRfcPageBreakLine(candidate)) return -1;
    if (hasRfcPageMarker(candidate)) sawMarker = true;
  }
  return -1;
}

function isAsciiTableStart(lines: string[], lineInCode: boolean[], idx: number): boolean {
  if (lineInCode[idx]) return false;
  const line = lines[idx] ?? "";
  const next = lines[idx + 1];
  if (next === undefined || lineInCode[idx + 1]) return false;
  if (isAsciiTableBorderLine(line) && isPipeFramedRow(next)) return true;
  if (isPipeFramedRow(line) && isAsciiTableBorderLine(next)) return true;
  return false;
}

function isTableSeparatorLine(line: string): boolean {
  return /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line)
    || /^\s*\|\s*:?-{3,}:?\s*\|\s*$/.test(line);
}

function isPipeFramedRow(line: string): boolean {
  return /^\s*\|.*\|\s*$/.test(line);
}

function isTableStart(lines: string[], lineInCode: boolean[], idx: number): boolean {
  if (lineInCode[idx]) return false;
  if (isAsciiTableStart(lines, lineInCode, idx)) return true;
  const line = lines[idx] ?? "";
  const next = lines[idx + 1];
  if (next !== undefined && !lineInCode[idx + 1] && line.includes("|") && isTableSeparatorLine(next)) {
    return true;
  }
  if (next !== undefined && !lineInCode[idx + 1] && isPipeFramedRow(line) && isPipeFramedRow(next)) {
    return true;
  }
  return false;
}

const APPENDIX_HEADING_RE = /^(?:links|structured data|on this page|table of contents|related (?:posts|articles|links)|share this|comments)$/i;
const LINK_TOKEN_RE = /\[[^\]]*\]\([^)]*\)|<https?:\/\/[^>]+>|https?:\/\/\S+/g;
const COOKIE_BANNER_RE = /\b(?:accept all cookies|reject all cookies|manage cookie(?:s| preferences)|we use cookies|cookie (?:policy|settings|preferences|consent))\b/i;
const NEWSLETTER_BANNER_RE = /\b(?:subscribe to (?:our|the) newsletter|sign up for (?:our|the) newsletter|get (?:weekly|daily) updates in your inbox|enter your email to subscribe)\b/i;
const COPYRIGHT_BANNER_RE = /^(?:©|\(c\)|copyright)\s*(?:19|20)\d{2}\b/im;
const LEGAL_TAIL_RE = /\b(?:all rights reserved|privacy policy|terms of (?:service|use))\b/i;
const SKIP_TO_CONTENT_RE = /\b(?:skip to (?:main )?content|skip navigation|jump to (?:main )?content)\b/i;
const COMMENTS_BOILERPLATE_RE = /\b(?:no comments yet|leave a comment|sign in to comment|log in to comment|be the first to comment|comments are closed)\b/i;
const SHARE_BOILERPLATE_RE = /\b(?:twitter|linkedin|facebook|reddit|hacker news|copy link|share on|email this)\b/i;

function linkStats(nonEmptyLines: string[]): { linkDensity: number; avgPlainWords: number; linkLineFrac: number; linkCount: number } {
  let totalNonWs = 0;
  let linkNonWs = 0;
  let totalPlainWords = 0;
  let linkLines = 0;
  let linkCount = 0;
  for (const line of nonEmptyLines) {
    const nonWs = line.replace(/\s+/g, "").length;
    totalNonWs += nonWs;
    const matches = line.match(LINK_TOKEN_RE);
    if (matches && matches.length > 0) {
      linkLines++;
      linkCount += matches.length;
      for (const m of matches) linkNonWs += m.replace(/\s+/g, "").length;
    }
    const plain = line
      .replace(LINK_TOKEN_RE, " ")
      .replace(/^\s*(?:[-*+]|\d+\.)\s+/, " ")
      .replace(/[|·•»>/#*_`~[\]()]/g, " ");
    const words = plain.match(/[A-Za-z0-9]{2,}/g);
    if (words) totalPlainWords += words.length;
  }
  return {
    linkDensity: totalNonWs > 0 ? linkNonWs / totalNonWs : 0,
    avgPlainWords: nonEmptyLines.length > 0 ? totalPlainWords / nonEmptyLines.length : 0,
    linkLineFrac: nonEmptyLines.length > 0 ? linkLines / nonEmptyLines.length : 0,
    linkCount,
  };
}

function looksLikeJsonLd(text: string): boolean {
  const stripped = text.replace(/^```(?:json|ld\+json|jsonld)?\s*/i, "").replace(/\s*```$/i, "").trim();
  if (!stripped) return false;
  if (/@context|@type|schema\.org/i.test(stripped)) return true;
  if ((stripped.startsWith("{") || stripped.startsWith("[")) && /"[^"]+"\s*:/.test(stripped)) return true;
  return false;
}

/** Conservative, high-precision deterministic chrome classification.
 *  Never alters cached file bytes; only governs rendered views and S1 scoring budget. */
export function classifyUnitChrome(
  heading: string,
  lines: string[],
  lineInCode: boolean[],
  isRootPreamble: boolean,
): ChromeKind {
  const nonEmpty: string[] = [];
  let codeLineCount = 0;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (l.trim() !== "") {
      nonEmpty.push(l);
      if (lineInCode[i]) codeLineCount++;
    }
  }
  if (nonEmpty.length === 0) return null;
  const trimmedHeading = heading.trim();
  const joined = nonEmpty.join("\n");
  const stats = linkStats(nonEmpty);

  // 1. Appendix boilerplate (webclaw `## Links` / `## Structured Data`, TOC, related links, etc.)
  if (trimmedHeading && APPENDIX_HEADING_RE.test(trimmedHeading)) {
    const lowerHeading = trimmedHeading.toLowerCase();
    if (lowerHeading === "structured data") {
      if (looksLikeJsonLd(joined) || stats.linkDensity > 0.6) return "appendix";
      return null;
    }
    if (lowerHeading === "links") {
      if (stats.linkDensity > 0.6 || (nonEmpty.length >= 2 && stats.linkLineFrac >= 0.7 && stats.avgPlainWords < 5)) {
        return "appendix";
      }
      return null;
    }
    if (lowerHeading === "comments") {
      if ((nonEmpty.length <= 4 && COMMENTS_BOILERPLATE_RE.test(joined)) || stats.linkDensity > 0.6) {
        return "appendix";
      }
      return null;
    }
    if (lowerHeading === "share this") {
      if (stats.linkDensity > 0.45 || (nonEmpty.length <= 6 && SHARE_BOILERPLATE_RE.test(joined))) {
        return "appendix";
      }
      return null;
    }
    // On this page / Table of Contents / Related Posts|Articles|Links
    if (stats.linkDensity > 0.45 || (stats.linkLineFrac >= 0.6 && stats.avgPlainWords < 5)) {
      return "appendix";
    }
    return null;
  }

  // Never classify substantive code-fence blocks as nav or banner.
  if (codeLineCount > nonEmpty.length * 0.5) return null;

  // 2. Navigation link wall or pre-H1 "Skip to content" preamble
  if (nonEmpty.length >= 5 && stats.linkDensity > 0.68 && stats.avgPlainWords < 4) {
    return "nav";
  }
  if (isRootPreamble && !trimmedHeading && SKIP_TO_CONTENT_RE.test(joined) && (stats.linkDensity > 0.4 || stats.linkCount >= 2)) {
    return "nav";
  }

  // 3. Short cookie/newsletter/copyright CTA banner (<= 6 non-empty lines, no code fences)
  if (codeLineCount === 0 && nonEmpty.length <= 6 && joined.length <= 600) {
    if (COOKIE_BANNER_RE.test(joined) || NEWSLETTER_BANNER_RE.test(joined)) {
      return "banner";
    }
    if (nonEmpty.length <= 4 && COPYRIGHT_BANNER_RE.test(joined) && (LEGAL_TAIL_RE.test(joined) || stats.linkDensity > 0.4)) {
      return "banner";
    }
  }

  return null;
}

/** Return true when a user query explicitly searches for terms matching a chrome unit. */
export function queryMatchesChrome(
  unit: Pick<SplitUnit, "heading" | "chrome"> & { sectionHeading?: string },
  query: string,
): boolean {
  if (!unit.chrome) return false;
  const q = query.trim();
  if (!q) return false;
  const qTokens = new Set(tokenize(q, false));
  if (qTokens.size === 0) return false;
  const headingText = [unit.heading, unit.sectionHeading].filter(Boolean).join(" ");
  if (headingText) {
    for (const tok of tokenize(headingText, false)) {
      if (qTokens.has(tok)) return true;
    }
  }
  if (unit.chrome === "appendix" && /structured\s+data|json-?ld|schema\.org/i.test(q) && /structured data/i.test(headingText)) {
    return true;
  }
  if (unit.chrome === "banner" && /\b(?:cookie|cookies|consent|newsletter|copyright)\b/i.test(q)) {
    return true;
  }
  if (unit.chrome === "nav" && /\b(?:navigation|navbar|skip to content|menu links)\b/i.test(q)) {
    return true;
  }
  return false;
}

type AtomicBlockKind = "blank" | "code" | "table" | "hr" | "list" | "prose";
interface AtomicBlock {
  kind: AtomicBlockKind;
  startIdx: number;
  endIdx: number;
  boldSubLead?: boolean;
  tableGridEndIdx?: number;
  tableCaption?: string;
}

interface TableStructure {
  kind: "ascii" | "markdown" | "pipe";
  headerStartIdx: number;
  headerEndIdx: number;
  rows: Array<{ startIdx: number; endIdx: number }>;
}

function extractTableStructure(lines: string[], startIdx: number, gridEndIdx: number): TableStructure {
  const first = lines[startIdx] ?? "";
  const second = lines[startIdx + 1] ?? "";
  if (isAsciiTableBorderLine(first) || isAsciiTableBorderLine(second)) {
    let sawPipe = false;
    let headerEndIdx = -1;
    const headerLimit = Math.min(gridEndIdx, startIdx + 10);
    for (let k = startIdx; k <= headerLimit; k++) {
      const l = lines[k]!;
      if (isPipeFramedRow(l)) sawPipe = true;
      else if (sawPipe && isAsciiTableHeaderBorderLine(l)) { headerEndIdx = k; break; }
    }
    if (headerEndIdx < 0) {
      sawPipe = false;
      const dashLimit = Math.min(gridEndIdx, startIdx + 6);
      for (let k = startIdx; k <= dashLimit; k++) {
        const l = lines[k]!;
        if (isPipeFramedRow(l)) sawPipe = true;
        else if (sawPipe && isAsciiTableBorderLine(l)) {
          for (let m = k + 1; m <= gridEndIdx; m++) {
            if (isPipeFramedRow(lines[m]!)) { headerEndIdx = k; break; }
          }
          break;
        }
      }
    }
    if (headerEndIdx < 0) headerEndIdx = Math.min(gridEndIdx, startIdx);

    const rows: Array<{ startIdx: number; endIdx: number }> = [];
    let cursor = headerEndIdx + 1;
    while (cursor <= gridEndIdx) {
      while (cursor <= gridEndIdx && !isAsciiTableBorderLine(lines[cursor]!) && !isPipeFramedRow(lines[cursor]!)) {
        cursor++;
      }
      if (cursor > gridEndIdx) break;
      const rStart = cursor;
      let sawRowPipe = false;
      while (cursor <= gridEndIdx) {
        const l = lines[cursor]!;
        if (isPipeFramedRow(l)) {
          sawRowPipe = true;
          cursor++;
          continue;
        }
        if (isAsciiTableBorderLine(l)) {
          cursor++;
          if (sawRowPipe) break;
          continue;
        }
        cursor++;
      }
      rows.push({ startIdx: rStart, endIdx: cursor - 1 });
    }
    return { kind: "ascii", headerStartIdx: startIdx, headerEndIdx, rows };
  }

  if (startIdx + 1 <= gridEndIdx && isTableSeparatorLine(second)) {
    const rows: Array<{ startIdx: number; endIdx: number }> = [];
    for (let r = startIdx + 2; r <= gridEndIdx; r++) rows.push({ startIdx: r, endIdx: r });
    return { kind: "markdown", headerStartIdx: startIdx, headerEndIdx: startIdx + 1, rows };
  }

  const rows: Array<{ startIdx: number; endIdx: number }> = [];
  for (let r = startIdx + 1; r <= gridEndIdx; r++) rows.push({ startIdx: r, endIdx: r });
  return { kind: "pipe", headerStartIdx: startIdx, headerEndIdx: startIdx, rows };
}

const BOLD_SUBLEAD_RE = /^\s*\*\*[^*\n]{2,100}\*\*(?:\s*[:—–-]\s*|\s*$)/;
const HR_RE = /^\s*(?:---+|\*\*\*+|___+)\s*$/;
const LIST_ITEM_RE = /^\s*(?:[-*+]\s+|\d+\.\s+)/;

function splitAtomicBlocks(lines: string[], lineInCode: boolean[]): AtomicBlock[] {
  const blocks: AtomicBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    if (lineInCode[i]) {
      const start = i;
      while (i < lines.length && lineInCode[i]) i++;
      blocks.push({ kind: "code", startIdx: start, endIdx: i - 1 });
      continue;
    }
    if (lines[i]!.trim() === "") {
      const start = i;
      while (i < lines.length && !lineInCode[i] && lines[i]!.trim() === "") i++;
      blocks.push({ kind: "blank", startIdx: start, endIdx: i - 1 });
      continue;
    }
    if (isTableStart(lines, lineInCode, i)) {
      const start = i;
      const asciiMode = isAsciiTableStart(lines, lineInCode, i);
      if (asciiMode) {
        i++;
        while (i < lines.length && !lineInCode[i]) {
          const cur = lines[i]!;
          if (isAsciiTableBorderLine(cur) || isPipeFramedRow(cur)) {
            i++;
            continue;
          }
          const resume = findAsciiTableResume(lines, lineInCode, i);
          if (resume > i) {
            i = resume;
            continue;
          }
          break;
        }
      } else {
        const hasSep = i + 1 < lines.length && !lineInCode[i + 1] && isTableSeparatorLine(lines[i + 1]!);
        i += hasSep ? 2 : 1;
        while (i < lines.length && !lineInCode[i] && lines[i]!.trim() !== "" && (lines[i]!.includes("|") || isPipeFramedRow(lines[i]!))) {
          i++;
        }
      }
      const gridEndIdx = i - 1;
      let endIdx = gridEndIdx;
      let tableCaption: string | undefined;
      let cap = i;
      while (cap < lines.length && cap <= i + 2 && !lineInCode[cap] && lines[cap]!.trim() === "") cap++;
      if (cap < lines.length && !lineInCode[cap] && TABLE_CAPTION_RE.test(lines[cap]!)) {
        tableCaption = lines[cap]!.trim();
        endIdx = cap;
        i = cap + 1;
      }
      blocks.push({ kind: "table", startIdx: start, endIdx, tableGridEndIdx: gridEndIdx, ...(tableCaption ? { tableCaption } : {}) });
      continue;
    }
    if (HR_RE.test(lines[i]!)) {
      blocks.push({ kind: "hr", startIdx: i, endIdx: i });
      i++;
      continue;
    }
    if (LIST_ITEM_RE.test(lines[i]!)) {
      const start = i;
      i++;
      while (
        i < lines.length &&
        !lineInCode[i] &&
        lines[i]!.trim() !== "" &&
        !HR_RE.test(lines[i]!) &&
        !LIST_ITEM_RE.test(lines[i]!) &&
        !isTableStart(lines, lineInCode, i)
      ) {
        i++;
      }
      blocks.push({ kind: "list", startIdx: start, endIdx: i - 1 });
      continue;
    }
    const start = i;
    const boldSubLead = BOLD_SUBLEAD_RE.test(lines[i]!);
    i++;
    while (
      i < lines.length &&
      !lineInCode[i] &&
      lines[i]!.trim() !== "" &&
      !HR_RE.test(lines[i]!) &&
      !LIST_ITEM_RE.test(lines[i]!) &&
      !isTableStart(lines, lineInCode, i) &&
      !BOLD_SUBLEAD_RE.test(lines[i]!)
    ) {
      i++;
    }
    blocks.push({ kind: "prose", startIdx: start, endIdx: i - 1, boldSubLead });
  }
  return blocks;
}

function rangeChars(lines: string[], from: number, to: number): number {
  let total = 0;
  for (let i = from; i <= to; i++) total += lines[i]!.length + 1;
  return total;
}

function splitUnits(body: string): Unit[] {
  const lines = body.split("\n");
  const units: Unit[] = [];
  let fence: FenceState | null = null;
  const headingStack: Array<{ level: number; text: string }> = [];
  let current: Unit | null = null;
  let sawHeading = false;
  const push = () => {
    if (current) {
      if (current.lines.length > 0) current.endLine = current.startLine + current.lines.length - 1;
      else current.endLine = current.startLine;
      current.chrome = classifyUnitChrome(current.heading, current.lines, current.lineInCode, !sawHeading && units.length === 0 && !current.heading);
      units.push(current);
      current = null;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (fence) {
      if (!current) current = { heading: "", headingLine: i + 1, hierarchy: [], startLine: i + 1, endLine: i + 1, lines: [], lineInCode: [], chrome: null };
      current.lines.push(line);
      current.lineInCode.push(true);
      if (isFenceClose(line, fence)) fence = null;
      continue;
    }
    const opened = matchFenceOpen(line);
    if (opened) {
      fence = opened;
      if (!current) current = { heading: "", headingLine: i + 1, hierarchy: [], startLine: i + 1, endLine: i + 1, lines: [], lineInCode: [], chrome: null };
      current.lines.push(line);
      current.lineInCode.push(true);
      continue;
    }
    const m = line.match(/^(#{1,6})\s+(.*)$/);
    if (m) {
      push();
      sawHeading = true;
      const level = m[1]!.length;
      const headingText = m[2]!.trim();
      while (headingStack.length > 0 && headingStack[headingStack.length - 1]!.level >= level) headingStack.pop();
      const hierarchy = headingStack.map((h) => h.text);
      headingStack.push({ level, text: headingText });
      current = { heading: headingText, headingLine: i + 1, hierarchy, startLine: i + 2, endLine: i + 2, lines: [], lineInCode: [], chrome: null };
      continue;
    }
    const setextLevel = isSetextCandidateLine(line) ? matchSetextUnderline(lines[i + 1]) : null;
    if (setextLevel !== null) {
      push();
      sawHeading = true;
      const headingText = line.trim();
      while (headingStack.length > 0 && headingStack[headingStack.length - 1]!.level >= setextLevel) headingStack.pop();
      const hierarchy = headingStack.map((h) => h.text);
      headingStack.push({ level: setextLevel, text: headingText });
      current = { heading: headingText, headingLine: i + 1, hierarchy, startLine: i + 3, endLine: i + 3, lines: [], lineInCode: [], chrome: null };
      i++; // consume setext underline
      continue;
    }
    const specHeading = matchNumberedSpecHeading(lines, i);
    if (specHeading) {
      push();
      sawHeading = true;
      while (headingStack.length > 0 && headingStack[headingStack.length - 1]!.level >= specHeading.level) headingStack.pop();
      const hierarchy = headingStack.map((h) => h.text);
      headingStack.push({ level: specHeading.level, text: specHeading.text });
      current = { heading: specHeading.text, headingLine: i + 1, hierarchy, startLine: i + 2, endLine: i + 2, lines: [], lineInCode: [], chrome: null };
      continue;
    }
    if (!current) current = { heading: "", headingLine: i + 1, hierarchy: [], startLine: i + 1, endLine: i + 1, lines: [], lineInCode: [], chrome: null };
    current.lines.push(line);
    current.lineInCode.push(false);
  }
  push();

  // Sub-split oversized units at table-safe & fence-safe atomic block boundaries,
  // preserving exact 1-based line ranges and per-line prose/code_fence identity.
  const out: Unit[] = [];
  for (const unit of units) {
    if (unit.lines.join("\n").length <= SUB_CHARS) { out.push(unit); continue; }
    const blocks = splitAtomicBlocks(unit.lines, unit.lineInCode);
    type SubChunk = {
      startLine: number;
      endLine: number;
      lines: string[];
      lineInCode: boolean[];
      tableHeader?: string;
      tableHeaderStartLine?: number;
      tableHeaderEndLine?: number;
      tableOriginLine?: number;
      tableCaption?: string;
    };
    const chunks: SubChunk[] = [];
    let chunkFirst = -1;
    let chunkLast = -1;
    let chunkChars = 0;
    let chunkCaption: string | undefined;
    const flush = () => {
      if (chunkFirst >= 0 && chunkLast >= chunkFirst) {
        chunks.push({
          startLine: unit.startLine + chunkFirst,
          endLine: unit.startLine + chunkLast,
          lines: unit.lines.slice(chunkFirst, chunkLast + 1),
          lineInCode: unit.lineInCode.slice(chunkFirst, chunkLast + 1),
          ...(chunkCaption ? { tableCaption: chunkCaption } : {}),
        });
      }
      chunkFirst = -1;
      chunkLast = -1;
      chunkChars = 0;
      chunkCaption = undefined;
    };

    for (const block of blocks) {
      if (block.kind === "blank") {
        if (chunkFirst >= 0 && chunkChars > SUB_CHARS / 2) flush();
        continue;
      }
      const blockChars = rangeChars(unit.lines, block.startIdx, block.endIdx);
      const gapChars = chunkFirst >= 0 && block.startIdx > chunkLast + 1
        ? rangeChars(unit.lines, chunkLast + 1, block.startIdx - 1)
        : 0;

      if (block.kind === "hr") {
        if (chunkFirst >= 0 && chunkChars > SUB_CHARS * 0.4) flush();
        continue;
      }

      // Code fences and Markdown tables are strictly atomic — never slice mid-fence or mid-table.
      if (block.kind === "code") {
        if (chunkFirst >= 0 && (chunkChars + gapChars + blockChars > SUB_CHARS || chunkChars > SUB_CHARS * 0.55)) {
          flush();
        }
        if (chunkFirst < 0) {
          chunkFirst = block.startIdx;
          chunkLast = block.endIdx;
          chunkChars = blockChars;
          if (blockChars > SUB_CHARS) flush();
        } else {
          chunkLast = block.endIdx;
          chunkChars += gapChars + blockChars;
        }
        continue;
      }
      if (block.kind === "table") {
        const gridEndIdx = block.tableGridEndIdx ?? block.endIdx;
        const tableLinesCount = gridEndIdx - block.startIdx + 1;
        if (tableLinesCount <= MAX_ATOMIC_TABLE_LINES || blockChars <= SUB_CHARS) {
          if (chunkFirst >= 0 && (chunkChars + gapChars + blockChars > SUB_CHARS || chunkChars > SUB_CHARS * 0.55)) {
            flush();
          }
          if (chunkFirst < 0) {
            chunkFirst = block.startIdx;
            chunkLast = block.endIdx;
            chunkChars = blockChars;
            chunkCaption = block.tableCaption;
            if (blockChars > SUB_CHARS) flush();
          } else {
            chunkLast = block.endIdx;
            chunkChars += gapChars + blockChars;
            if (block.tableCaption && !chunkCaption) chunkCaption = block.tableCaption;
          }
          continue;
        }
        flush();
        const structure = extractTableStructure(unit.lines, block.startIdx, gridEndIdx);
        const headerText = unit.lines.slice(structure.headerStartIdx, structure.headerEndIdx + 1).join("\n");
        const headerStartLine = unit.startLine + structure.headerStartIdx;
        const headerEndLine = unit.startLine + structure.headerEndIdx;
        const originLine = unit.startLine + block.startIdx;
        if (structure.rows.length <= 1) {
          chunks.push({
            startLine: unit.startLine + block.startIdx,
            endLine: unit.startLine + block.endIdx,
            lines: unit.lines.slice(block.startIdx, block.endIdx + 1),
            lineInCode: unit.lineInCode.slice(block.startIdx, block.endIdx + 1),
            tableOriginLine: originLine,
            ...(block.tableCaption ? { tableCaption: block.tableCaption } : {}),
          });
          continue;
        }
        let sliceFirst = block.startIdx;
        let sliceLast = structure.headerEndIdx;
        let sliceChars = rangeChars(unit.lines, sliceFirst, sliceLast);
        let isFirstSlice = true;
        const emitTableSlice = (isFinal: boolean) => {
          const finalEnd = isFinal ? block.endIdx : sliceLast;
          chunks.push({
            startLine: unit.startLine + sliceFirst,
            endLine: unit.startLine + finalEnd,
            lines: unit.lines.slice(sliceFirst, finalEnd + 1),
            lineInCode: unit.lineInCode.slice(sliceFirst, finalEnd + 1),
            tableOriginLine: originLine,
            ...(!isFirstSlice ? {
              tableHeader: headerText,
              tableHeaderStartLine: headerStartLine,
              tableHeaderEndLine: headerEndLine,
            } : {}),
            ...(block.tableCaption ? { tableCaption: block.tableCaption } : {}),
          });
          isFirstSlice = false;
        };
        let hasRowInSlice = false;
        for (const row of structure.rows) {
          const rowChars = rangeChars(unit.lines, row.startIdx, row.endIdx);
          const projectedLines = row.endIdx - sliceFirst + 1;
          const currentLines = sliceLast - sliceFirst + 1;
          const wouldExceedLines = projectedLines > MAX_ATOMIC_TABLE_LINES;
          const softFlush = currentLines >= 28 && sliceChars + rowChars > Math.max(SUB_CHARS, 3_600);
          if (hasRowInSlice && (wouldExceedLines || softFlush)) {
            emitTableSlice(false);
            sliceFirst = row.startIdx;
            sliceLast = row.endIdx;
            sliceChars = rowChars;
            hasRowInSlice = true;
          } else {
            sliceLast = row.endIdx;
            sliceChars += rowChars;
            hasRowInSlice = true;
          }
        }
        if (hasRowInSlice) emitTableSlice(true);
        continue;
      }

      // Prose or list block fitting within SUB_CHARS.
      if (blockChars <= SUB_CHARS) {
        if (
          chunkFirst >= 0 &&
          (chunkChars + gapChars + blockChars > SUB_CHARS || (block.boldSubLead && chunkChars > SUB_CHARS * 0.5))
        ) {
          flush();
        }
        if (chunkFirst < 0) {
          chunkFirst = block.startIdx;
          chunkLast = block.endIdx;
          chunkChars = blockChars;
        } else {
          chunkLast = block.endIdx;
          chunkChars += gapChars + blockChars;
        }
        continue;
      }

      // Oversized non-table, non-fence prose/list block: split on line boundaries (and slice
      // single unbreakable lines like minified JSON at SUB_CHARS on the same line number).
      flush();
      let subFirst = -1;
      let subLast = -1;
      let subChars = 0;
      const flushSub = () => {
        if (subFirst >= 0 && subLast >= subFirst) {
          chunks.push({
            startLine: unit.startLine + subFirst,
            endLine: unit.startLine + subLast,
            lines: unit.lines.slice(subFirst, subLast + 1),
            lineInCode: unit.lineInCode.slice(subFirst, subLast + 1),
          });
        }
        subFirst = -1;
        subLast = -1;
        subChars = 0;
      };
      for (let idx = block.startIdx; idx <= block.endIdx; idx++) {
        const line = unit.lines[idx]!;
        const inCode = unit.lineInCode[idx] ?? false;
        const cost = line.length + 1;
        if (cost >= SUB_CHARS) {
          flushSub();
          const absLine = unit.startLine + idx;
          for (let s = 0; s < line.length; s += SUB_CHARS) {
            chunks.push({ startLine: absLine, endLine: absLine, lines: [line.slice(s, s + SUB_CHARS)], lineInCode: [inCode] });
          }
          continue;
        }
        if (subFirst >= 0 && subChars + cost > SUB_CHARS) flushSub();
        if (subFirst < 0) subFirst = idx;
        subLast = idx;
        subChars += cost;
      }
      flushSub();
    }
    flush();
    if (chunks.length <= 1) { out.push(unit); continue; }
    chunks.forEach((c, cIdx) => {
      const firstIdx = c.lines.findIndex((l) => l.trim() !== "");
      const first = firstIdx >= 0 ? c.lines[firstIdx]! : "";
      const isListItem = firstIdx >= 0 && !c.lineInCode[firstIdx] && (/^\s*[-*]\s+/.test(first) || /^\s*\d+\.\s+/.test(first));
      const label = isListItem ? first.trim().slice(0, 80) : unit.heading;
      const hierarchy = isListItem && unit.heading ? [...unit.hierarchy, unit.heading] : unit.hierarchy;
      const chunkChrome = unit.chrome ?? classifyUnitChrome(label, c.lines, c.lineInCode, !unit.heading && cIdx === 0 && unit.startLine <= 15);
      out.push({
        heading: label,
        ...(isListItem && unit.heading ? { sectionHeading: unit.heading } : {}),
        headingLine: cIdx === 0 && !isListItem ? unit.headingLine : c.startLine,
        hierarchy,
        startLine: c.startLine,
        endLine: c.endLine,
        lines: c.lines,
        lineInCode: c.lineInCode,
        chrome: chunkChrome,
        ...(c.tableHeader ? { tableHeader: c.tableHeader, tableHeaderStartLine: c.tableHeaderStartLine, tableHeaderEndLine: c.tableHeaderEndLine } : {}),
        ...(c.tableOriginLine !== undefined ? { tableOriginLine: c.tableOriginLine } : {}),
        ...(c.tableCaption ? { tableCaption: c.tableCaption } : {}),
      });
    });
  }
  return out.filter((u) => u.lines.some((l) => l.trim()));
}

/** Exported 1-based table-safe, fence-safe unit splitter shared by BM25F ranking,
 *  chrome stripping, and System One rescue. */
export function splitRankedUnits(body: string): SplitUnit[] {
  return splitUnits(body).map(toSplitUnit);
}

/** Heading-only navigation (ATX levels 1..maxDepth and setext ===/---, outside code fences)
 *  with 1-based line numbers (body-relative; printers add bodyStartLine-1). */
export function headingNav(body: string, maxDepth = 3): NavHeading[] {
  const nav: NavHeading[] = [];
  let fence: FenceState | null = null;
  const lines = body.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (fence) {
      if (isFenceClose(line, fence)) fence = null;
      continue;
    }
    const opened = matchFenceOpen(line);
    if (opened) { fence = opened; continue; }
    const m = line.match(/^(#{1,6})\s+(.*)$/);
    if (m) {
      if (m[1]!.length <= maxDepth) nav.push({ level: m[1]!.length, text: m[2]!.trim(), line: i + 1 });
      continue;
    }
    const setextLevel = isSetextCandidateLine(line) ? matchSetextUnderline(lines[i + 1]) : null;
    if (setextLevel !== null) {
      if (setextLevel <= maxDepth) nav.push({ level: setextLevel, text: line.trim(), line: i + 1 });
      i++;
      continue;
    }
    const specHeading = matchNumberedSpecHeading(lines, i);
    if (specHeading && specHeading.level <= maxDepth) {
      nav.push({ level: specHeading.level, text: specHeading.text, line: i + 1 });
    }
  }
  return nav;
}

interface TokenOcc {
  term: string;
  pos: number;
  isCompound: boolean;
  isSingleDigit: boolean;
}

/** Mini stemmer (plurals, -ed/-ing, -ly, CVC-final-e) used ONLY for the not-found retry
 *  pass, so a vague query like "who gets paged at night" can still find "page the storage
 *  lead" (paged -> pag == page -> pag). Never changes the primary ranking. */
function stem(t: string): string {
  if (t.length <= 3) return t;
  let s = t;
  if (s.endsWith("ies") && s.length > 4) s = s.slice(0, -3) + "y";
  else if (s.endsWith("es") && s.length > 4 && /[sxz]|ch$/.test(s.slice(0, -2))) s = s.slice(0, -2);
  else if (s.endsWith("s") && !s.endsWith("ss") && s.length > 3) s = s.slice(0, -1);
  if (s.endsWith("ing") && s.length > 5) s = s.slice(0, -3);
  else if (s.endsWith("ed") && s.length > 4) s = s.slice(0, -2);
  if (s.endsWith("ly") && s.length > 4) s = s.slice(0, -2);
  if (s.endsWith("e") && s.length > 3 && /[bcdfghjklmnpqrstvwxz][aeiouy][bcdfghjklmnpqrstvwxz]e$/.test(s)) s = s.slice(0, -1);
  return s;
}

/** CamelCase / acronym / digit / snake_case sub-tokenizer.
 *  Examples:
 *  - "HTTPServer2" -> ["http", "server", "2", "httpserver2"]
 *  - "oauth2_refresh_token" -> ["oauth", "2", "oauth2", "refresh", "token"]
 *  Real sub-tokens advance token position and field length; compound aliases share the
 *  start position without inflating length or disrupting phrase adjacency. */
function tokenizeWithMeta(text: string, useStem = false): { tokens: TokenOcc[]; length: number } {
  const tokens: TokenOcc[] = [];
  let pos = 0;
  const runs = text.match(/[A-Za-z0-9_]+/g);
  if (!runs) return { tokens, length: 0 };
  for (const run of runs) {
    const parts = run.split(/_+/);
    for (const part of parts) {
      if (!part) continue;
      const rawSubs = part
        .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .replace(/([A-Za-z])([0-9])/g, "$1 $2")
        .replace(/([0-9])([A-Za-z])/g, "$1 $2")
        .toLowerCase()
        .split(/\s+/);
      const kept: string[] = [];
      for (const s of rawSubs) {
        if ((s.length > 1 || /^\d+$/.test(s)) && !STOP.has(s)) kept.push(s);
      }
      if (kept.length === 0) continue;
      const partStart = pos;
      for (const s of kept) {
        tokens.push({
          term: useStem ? stem(s) : s,
          pos,
          isCompound: false,
          isSingleDigit: /^\d$/.test(s),
        });
        pos++;
      }
      if (kept.length > 1) {
        const compound = part.toLowerCase();
        if (compound.length > 1 && !STOP.has(compound)) {
          tokens.push({
            term: useStem ? stem(compound) : compound,
            pos: partStart,
            isCompound: true,
            isSingleDigit: false,
          });
        }
      }
    }
  }
  return { tokens, length: pos };
}

function tokenize(text: string, useStem = false): string[] {
  return tokenizeWithMeta(text, useStem).tokens.map((t) => t.term);
}

interface IndexedUnit {
  headingTf: Map<string, number>;
  hierarchyTf: Map<string, number>;
  proseTf: Map<string, number>;
  codeTf: Map<string, number>;
  headingLen: number;
  hierarchyLen: number;
  proseLen: number;
  codeLen: number;
  /** Ordered non-compound positions across heading (gap +10) then body lines for proximity scoring. */
  termPositions: Map<string, number[]>;
}

function buildFieldTf(tokens: TokenOcc[]): Map<string, number> {
  const tf = new Map<string, number>();
  for (const tok of tokens) tf.set(tok.term, (tf.get(tok.term) ?? 0) + 1);
  return tf;
}

function indexUnit(unit: Unit, useStem: boolean): IndexedUnit {
  const headingText = unit.tableCaption && !unit.heading.toLowerCase().includes(unit.tableCaption.toLowerCase())
    ? [unit.heading, unit.tableCaption].filter(Boolean).join(" ")
    : unit.heading;
  const headingMeta = tokenizeWithMeta(headingText, useStem);
  const hierarchyMeta = tokenizeWithMeta(unit.hierarchy.join(" "), useStem);
  const proseLines: string[] = [];
  const codeLines: string[] = [];
  if (unit.tableHeader) proseLines.push(unit.tableHeader);
  for (let i = 0; i < unit.lines.length; i++) {
    if (unit.lineInCode[i]) codeLines.push(unit.lines[i]!);
    else proseLines.push(unit.lines[i]!);
  }
  const proseMeta = tokenizeWithMeta(proseLines.join("\n"), useStem);
  const codeMeta = tokenizeWithMeta(codeLines.join("\n"), useStem);

  // Build unified position index across heading + body (in document order) for phrase/proximity boost.
  const termPositions = new Map<string, number[]>();
  const addPos = (term: string, p: number) => {
    let arr = termPositions.get(term);
    if (!arr) { arr = []; termPositions.set(term, arr); }
    arr.push(p);
  };
  for (const tok of headingMeta.tokens) {
    if (!tok.isCompound) addPos(tok.term, tok.pos);
  }
  const bodyOffset = headingMeta.length > 0 ? headingMeta.length + 10 : 0;
  const bodyMeta = tokenizeWithMeta(unit.lines.join("\n"), useStem);
  for (const tok of bodyMeta.tokens) {
    if (!tok.isCompound) addPos(tok.term, bodyOffset + tok.pos);
  }

  return {
    headingTf: buildFieldTf(headingMeta.tokens),
    hierarchyTf: buildFieldTf(hierarchyMeta.tokens),
    proseTf: buildFieldTf(proseMeta.tokens),
    codeTf: buildFieldTf(codeMeta.tokens),
    headingLen: headingMeta.length,
    hierarchyLen: hierarchyMeta.length,
    proseLen: proseMeta.length,
    codeLen: codeMeta.length,
    termPositions,
  };
}

function avgNonZero(values: number[]): number {
  let sum = 0;
  let count = 0;
  for (const v of values) {
    if (v > 0) { sum += v; count++; }
  }
  return count > 0 ? sum / count : 1;
}

/** Exact contiguous phrase & tight-span proximity multiplier in [1.0, EXACT_PHRASE_BOOST]. */
function proximityMultiplier(indexed: IndexedUnit, phraseTerms: string[]): number {
  if (phraseTerms.length < 2) return 1;
  const uniqueTerms = [...new Set(phraseTerms)];
  if (uniqueTerms.length < 2) return 1;

  // Check how many distinct phrase terms exist in this unit's heading/body positions.
  const matchedTerms = uniqueTerms.filter((t) => (indexed.termPositions.get(t)?.length ?? 0) > 0);
  if (matchedTerms.length < 2) return 1;

  // 1. Exact ordered contiguous phrase check (all phraseTerms in exact adjacent order).
  const firstPositions = indexed.termPositions.get(phraseTerms[0]!);
  if (firstPositions && firstPositions.length > 0) {
    const posSets = phraseTerms.map((t) => new Set(indexed.termPositions.get(t) ?? []));
    for (const startPos of firstPositions) {
      let exact = true;
      for (let k = 1; k < phraseTerms.length; k++) {
        if (!posSets[k]!.has(startPos + k)) { exact = false; break; }
      }
      if (exact) return EXACT_PHRASE_BOOST;
    }
  }

  // 2. Consecutive query bigram proximity (adjacent/near-adjacent pairs).
  let bigramHits = 0;
  const totalBigrams = phraseTerms.length - 1;
  for (let k = 0; k < totalBigrams; k++) {
    const aPos = indexed.termPositions.get(phraseTerms[k]!);
    const bPos = indexed.termPositions.get(phraseTerms[k + 1]!);
    if (!aPos?.length || !bPos?.length) continue;
    let bestPair = 0;
    // Two-pointer scan over sorted position lists.
    let ia = 0;
    let ib = 0;
    while (ia < aPos.length && ib < bPos.length) {
      const diff = bPos[ib]! - aPos[ia]!;
      if (diff >= 1 && diff <= 2) { bestPair = 1; break; }
      if (Math.abs(diff) <= 3 && diff !== 0) bestPair = Math.max(bestPair, 0.5);
      if (aPos[ia]! < bPos[ib]!) ia++;
      else ib++;
    }
    bigramHits += bestPair;
  }
  const bigramFrac = bigramHits / totalBigrams;

  // 3. Minimum covering window (tight span) across all matched distinct phrase terms.
  const merged: Array<{ pos: number; termIdx: number }> = [];
  for (let idx = 0; idx < matchedTerms.length; idx++) {
    const positions = indexed.termPositions.get(matchedTerms[idx]!)!;
    for (const pos of positions) merged.push({ pos, termIdx: idx });
  }
  merged.sort((a, b) => a.pos - b.pos);
  const needed = matchedTerms.length;
  const counts = new Int32Array(needed);
  let have = 0;
  let left = 0;
  let minSpan = Number.POSITIVE_INFINITY;
  for (let right = 0; right < merged.length; right++) {
    const rIdx = merged[right]!.termIdx;
    if (counts[rIdx] === 0) have++;
    counts[rIdx]!++;
    while (have === needed && left <= right) {
      const span = merged[right]!.pos - merged[left]!.pos + 1;
      if (span < minSpan) minSpan = span;
      const lIdx = merged[left]!.termIdx;
      counts[lIdx]!--;
      if (counts[lIdx] === 0) have--;
      left++;
    }
  }
  const tightness = Number.isFinite(minSpan) && minSpan > 0 ? Math.min(1, needed / minSpan) : 0;
  const coverage = needed / uniqueTerms.length;
  return 1 + 0.15 * bigramFrac + 0.15 * tightness * coverage;
}

function scoreUnits(units: Unit[], query: string, useStem = false): Array<{ unit: Unit; score: number }> {
  const queryMeta = tokenizeWithMeta(query, useStem);
  const n = units.length;
  if (!queryMeta.tokens.length || !n) return units.map((unit) => ({ unit, score: 0 }));

  // Deduplicate query terms and distinguish non-digit terms from bare single-digit sub-tokens.
  const uniqueQuery = new Map<string, { isSingleDigit: boolean }>();
  const phraseTerms: string[] = [];
  for (const tok of queryMeta.tokens) {
    if (!tok.isCompound) phraseTerms.push(tok.term);
    const prev = uniqueQuery.get(tok.term);
    if (!prev) uniqueQuery.set(tok.term, { isSingleDigit: tok.isSingleDigit });
    else if (!tok.isSingleDigit) prev.isSingleDigit = false;
  }
  const hasNonDigitQuery = [...uniqueQuery.values()].some((v) => !v.isSingleDigit);
  const singleDigitQueryCount = [...uniqueQuery.values()].filter((v) => v.isSingleDigit).length;

  const indexed = units.map((u) => indexUnit(u, useStem));
  const avgHeading = avgNonZero(indexed.map((u) => u.headingLen));
  const avgHierarchy = avgNonZero(indexed.map((u) => u.hierarchyLen));
  const avgProse = avgNonZero(indexed.map((u) => u.proseLen));
  const avgCode = avgNonZero(indexed.map((u) => u.codeLen));

  // Compute document frequency across all fields per unit.
  const df = new Map<string, number>();
  for (const u of indexed) {
    const seen = new Set<string>();
    for (const map of [u.headingTf, u.hierarchyTf, u.proseTf, u.codeTf]) {
      for (const t of map.keys()) seen.add(t);
    }
    for (const t of seen) df.set(t, (df.get(t) ?? 0) + 1);
  }

  const scored = units.map((unit, i) => {
    const idx = indexed[i]!;
    let score = 0;
    let nonDigitHits = 0;
    let digitHits = 0;
    for (const [term, meta] of uniqueQuery) {
      const hTf = idx.headingTf.get(term) ?? 0;
      const hiTf = idx.hierarchyTf.get(term) ?? 0;
      const pTf = idx.proseTf.get(term) ?? 0;
      const cTf = idx.codeTf.get(term) ?? 0;
      if (hTf === 0 && hiTf === 0 && pTf === 0 && cTf === 0) continue;

      if (meta.isSingleDigit) digitHits++;
      else nonDigitHits++;

      let pseudoTf = 0;
      if (hTf > 0) pseudoTf += (FIELD_WEIGHTS.heading * hTf) / (1 - FIELD_B.heading + FIELD_B.heading * (idx.headingLen / avgHeading));
      if (hiTf > 0) pseudoTf += (FIELD_WEIGHTS.hierarchy * hiTf) / (1 - FIELD_B.hierarchy + FIELD_B.hierarchy * (idx.hierarchyLen / avgHierarchy));
      if (pTf > 0) pseudoTf += (FIELD_WEIGHTS.prose * pTf) / (1 - FIELD_B.prose + FIELD_B.prose * (idx.proseLen / avgProse));
      if (cTf > 0) pseudoTf += (FIELD_WEIGHTS.code * cTf) / (1 - FIELD_B.code + FIELD_B.code * (idx.codeLen / avgCode));

      const docFreq = df.get(term) ?? 0;
      const idf = Math.log((n - docFreq + 0.5) / (docFreq + 0.5) + 1);
      const qw = hasNonDigitQuery && meta.isSingleDigit ? SINGLE_DIGIT_QUERY_WEIGHT : 1;
      score += qw * idf * ((pseudoTf * (K1 + 1)) / (pseudoTf + K1));
    }
    // Prevent a lone stray single-digit sub-token (e.g. "2" from "HTTPServer2") from matching
    // an unrelated numbered list when the query also carries real word terms.
    if (hasNonDigitQuery && nonDigitHits === 0 && singleDigitQueryCount <= 1 && digitHits <= 1) {
      score = 0;
    }
    return { unit, idx, score };
  }).sort((a, b) => b.score - a.score);

  // Apply exact-phrase & tight-span proximity boost to top positive candidates.
  if (phraseTerms.length >= 2) {
    const limit = Math.min(PROXIMITY_TOP_CANDIDATES, scored.length);
    let boosted = false;
    for (let i = 0; i < limit; i++) {
      const entry = scored[i]!;
      if (entry.score <= 0) break;
      const mult = proximityMultiplier(entry.idx, phraseTerms);
      if (mult > 1) {
        entry.score *= mult;
        boosted = true;
      }
    }
    if (boosted) scored.sort((a, b) => b.score - a.score);
  }

  return scored.map(({ unit, score }) => ({ unit, score }));
}

/** Second chance for the not-found case: stem both sides and re-score with BM25F.
 *  Returns the stemmed ranking when it finds matches, otherwise an empty list. */
function stemmedRetry(units: Unit[], query: string): Array<{ unit: Unit; score: number }> {
  const scored = scoreUnits(units, query, true);
  return (scored[0]?.score ?? 0) > 0 ? scored : [];
}

function toSplitUnit(u: Unit): SplitUnit {
  return {
    heading: u.heading,
    ...(u.sectionHeading ? { sectionHeading: u.sectionHeading } : {}),
    headingLine: u.headingLine,
    startLine: u.startLine,
    endLine: u.endLine,
    text: u.lines.join("\n").trim(),
    chrome: u.chrome,
    ...(u.tableHeader ? { tableHeader: u.tableHeader, tableHeaderStartLine: u.tableHeaderStartLine, tableHeaderEndLine: u.tableHeaderEndLine } : {}),
    ...(u.tableOriginLine !== undefined ? { tableOriginLine: u.tableOriginLine } : {}),
    ...(u.tableCaption ? { tableCaption: u.tableCaption } : {}),
  };
}

function filterSearchableUnits(units: Unit[], query: string): Unit[] {
  const eligible = units.filter((u) => !u.chrome || queryMatchesChrome(u, query));
  return eligible.length > 0 ? eligible : units;
}

/** Rank the page's units against a query. notFound=true only when the query shares no
 *  meaningful term (exact or stemmed) with any unit — the measured true-absence signal. */
export function querySections(body: string, query: string, topN = TOP_N): QueryRank {
  const allUnits = splitUnits(body);
  const units = filterSearchableUnits(allUnits, query);
  const ranked = scoreUnits(units, query);
  const topScore = ranked[0]?.score ?? 0;
  const retried = topScore === 0 ? stemmedRetry(units, query) : ranked;
  const positives = retried.filter((r) => r.score > 0);
  // Respect the bounded top-N char budget (6,450 for top-3) when atomic tables/fences exceed
  // SUB_CHARS: always admit rank #1 intact, and skip oversized lower-ranked units that would
  // blow the budget so the next fitting section fills the slot. Exhaustive callers (topN > 5)
  // bypass the char cap.
  const charCap = topN <= TOP_N_MAX ? 6_450 + Math.max(0, topN - TOP_N) * SUB_CHARS : Number.POSITIVE_INFINITY;
  const sections: RankedSection[] = [];
  let totalChars = 0;
  for (const r of positives) {
    if (sections.length >= topN) break;
    const split = toSplitUnit(r.unit);
    if (sections.length > 0 && totalChars + split.text.length > charCap) continue;
    sections.push({ ...split, score: r.score });
    totalChars += split.text.length;
  }
  return { sections, pageTokens: estimateTokens(body), topScore: retried[0]?.score ?? 0, notFound: sections.length === 0, unitCount: units.length };
}

/** Select top matching verbatim logical sections for query-selective rendering within
 *  a token budget, plus the exact list of omitted units for lossless cache-line footers. */
export function selectQuerySections(
  body: string,
  query: string,
  opts?: { maxTokens?: number; maxSections?: number },
): SectionSelection {
  const maxTokens = opts?.maxTokens ?? 3_500;
  const maxSections = opts?.maxSections ?? 8;
  const allUnits = splitUnits(body);
  const searchable = filterSearchableUnits(allUnits, query);
  const ranked = scoreUnits(searchable, query);
  const rawTop = ranked[0]?.score ?? 0;
  const retried = rawTop === 0 ? stemmedRetry(searchable, query) : ranked;
  const topScore = retried[0]?.score ?? 0;
  const positives = retried.filter((r) => r.score > 0);

  if (positives.length === 0) {
    return {
      selected: [],
      omitted: allUnits.map(toSplitUnit),
      allUnits: allUnits.map(toSplitUnit),
      topScore: 0,
      notFound: true,
      substantiveCount: searchable.length,
    };
  }

  // Admit strong matches relative to topScore within the token budget (always keep #1).
  const relativeFloor = Math.max(WEAK_SCORE_FLOOR * 0.75, topScore * 0.30);
  const chosenUnits = new Set<Unit>();
  const selected: RankedSection[] = [];
  let usedTokens = 0;
  for (let i = 0; i < positives.length && selected.length < maxSections; i++) {
    const item = positives[i]!;
    if (i > 0 && item.score < relativeFloor) break;
    const split = toSplitUnit(item.unit);
    const tok = estimateTokens(split.heading) + estimateTokens(split.text) + 20;
    if (selected.length > 0 && usedTokens + tok > maxTokens) continue;
    chosenUnits.add(item.unit);
    selected.push({ ...split, score: item.score });
    usedTokens += tok;
  }

  const omitted = allUnits.filter((u) => !chosenUnits.has(u)).map(toSplitUnit);
  return {
    selected,
    omitted,
    allUnits: allUnits.map(toSplitUnit),
    topScore,
    notFound: false,
    substantiveCount: searchable.length,
  };
}

/** Exact 1-based end line of a unit (body-relative). */
function trimmedEndLine(unit: SplitUnit): number {
  return Math.max(unit.startLine, unit.endLine);
}

/** Format omitted sections or stripped boilerplate as a lossless cache-line footer.
 *  Merges consecutive omitted sub-chunks sharing a heading into one Lstart-end span. */
export function formatOmittedSectionsFooter(
  omitted: SplitUnit[],
  offset: number,
  opts?: { cachePath?: string; boilerplateOnly?: boolean; maxEntries?: number },
): string {
  if (omitted.length === 0) return "";
  const safeOffset = Number.isInteger(offset) && offset >= 0 ? offset : 0;
  const maxEntries = opts?.maxEntries ?? 40;

  interface MergedEntry {
    label: string;
    headingLine: number;
    startLine: number;
    endLine: number;
    chrome: ChromeKind;
  }
  const merged: MergedEntry[] = [];
  for (const u of omitted) {
    const rawLabel = u.sectionHeading || u.heading;
    const label = rawLabel
      ? `## ${rawLabel}`
      : u.chrome === "nav"
        ? "Nav preamble"
        : u.chrome === "banner"
          ? "Banner"
          : "(preamble)";
    const spanStart = Math.min(u.headingLine, u.startLine) + safeOffset;
    const spanEnd = Math.max(spanStart, trimmedEndLine(u) + safeOffset);
    const prev = merged[merged.length - 1];
    if (prev && prev.label === label && prev.chrome === u.chrome && spanStart <= prev.endLine + 3) {
      prev.endLine = Math.max(prev.endLine, spanEnd);
    } else {
      merged.push({ label, headingLine: u.headingLine + safeOffset, startLine: spanStart, endLine: spanEnd, chrome: u.chrome });
    }
  }

  if (opts?.boilerplateOnly) {
    const items = merged.map((m) => `${m.label} (L${m.startLine}-${m.endLine})`);
    return `Omitted boilerplate (recoverable from Cache${opts.cachePath ? `: ${opts.cachePath}` : ""}): ${items.join(", ")}`;
  }

  const shown = merged.slice(0, maxEntries);
  const lines = [`Omitted sections (recoverable from Cache${opts?.cachePath ? `: ${opts.cachePath}` : ""}):`];
  for (const m of shown) {
    const chromeTag = m.chrome ? ` [chrome: ${m.chrome}]` : "";
    lines.push(`- ${m.label}${chromeTag} (cache line ${m.headingLine} · L${m.startLine}-${m.endLine})`);
  }
  if (merged.length > shown.length) {
    const rest = merged.slice(shown.length);
    const firstRest = rest[0]!;
    const lastRest = rest[rest.length - 1]!;
    lines.push(`- ... and ${rest.length} more section(s) (L${firstRest.startLine}-${lastRest.endLine})`);
  }
  return lines.join("\n");
}

/** Best-matching line inside a unit: the line with the most distinct query terms. */
function bestLine(unit: Unit, query: string): number {
  const qExact = [...new Set(tokenize(query, false))];
  const qStem = [...new Set(tokenize(query, true))];
  if (!qExact.length) return unit.startLine;
  let best = unit.startLine;
  let bestHits = 0;
  unit.lines.forEach((line, index) => {
    const lineToks = new Set(tokenize(line, false));
    let hits = qExact.filter((term) => lineToks.has(term)).length;
    if (hits === 0) {
      const lineStemToks = new Set(tokenize(line, true));
      hits = qStem.filter((term) => lineStemToks.has(term)).length * 0.5;
    }
    if (hits > bestHits) { bestHits = hits; best = unit.startLine + index; }
  });
  return best;
}

/** Snippet view: the top-N ranked units with the best line plus up to 3 context lines
 *  above/below (clamped to the section) and the section's exact line range, so an agent
 *  can read the cached file at precisely those lines after seeing the match. */
export function rankSnippets(body: string, query: string, topN = TOP_N): SnippetRank {
  const allUnits = splitUnits(body);
  const units = filterSearchableUnits(allUnits, query);
  const ranked = scoreUnits(units, query);
  const retried = (ranked[0]?.score ?? 0) === 0 ? stemmedRetry(units, query) : ranked;
  const topScore = retried[0]?.score ?? 0;
  const picked = retried.filter((item) => item.score > 0).slice(0, topN);
  const snippets: RankedSnippet[] = picked.map(({ unit, score }) => {
    const matchLine = bestLine(unit, query);
    const context = buildSnippetContext(unit, matchLine);
    return {
      heading: unit.heading || "(root)",
      headingLine: unit.headingLine,
      startLine: unit.startLine,
      endLine: unit.endLine,
      matchLine,
      score,
      context,
    };
  });
  return { snippets, topScore, notFound: snippets.length === 0, unitCount: units.length };
}

function buildSnippetContext(unit: Unit, matchLine: number): SnippetContextLine[] {
  const matchIdx = Math.max(0, Math.min(unit.lines.length - 1, matchLine - unit.startLine));

  // Continuation chunk of a >60-line split table: attach table header lines + row-aligned match window.
  if (unit.tableHeader && unit.tableHeaderStartLine !== undefined) {
    const headerLines = unit.tableHeader.split("\n");
    const context: SnippetContextLine[] = headerLines.map((text, idx) => ({
      line: unit.tableHeaderStartLine! + idx,
      text,
    }));
    let winStart = Math.max(0, matchIdx - 4);
    let winEnd = Math.min(unit.lines.length - 1, matchIdx + 4);
    while (winStart > 0 && isPipeFramedRow(unit.lines[winStart]!)) winStart--;
    while (winEnd + 1 < unit.lines.length && isPipeFramedRow(unit.lines[winEnd]!)) winEnd++;
    for (let idx = winStart; idx <= winEnd; idx++) {
      context.push({ line: unit.startLine + idx, text: unit.lines[idx] ?? "" });
    }
    return context;
  }

  // Check whether matchLine sits inside a table block within this unit.
  const blocks = splitAtomicBlocks(unit.lines, unit.lineInCode);
  const tableBlock = blocks.find((b) => b.kind === "table" && matchIdx >= b.startIdx && matchIdx <= b.endIdx);
  if (tableBlock) {
    const gridEndIdx = tableBlock.tableGridEndIdx ?? tableBlock.endIdx;
    const gridLineCount = gridEndIdx - tableBlock.startIdx + 1;
    if (gridLineCount <= MAX_ATOMIC_TABLE_LINES) {
      const context: SnippetContextLine[] = [];
      for (let idx = tableBlock.startIdx; idx <= tableBlock.endIdx; idx++) {
        context.push({ line: unit.startLine + idx, text: unit.lines[idx] ?? "" });
      }
      return context;
    }
    const structure = extractTableStructure(unit.lines, tableBlock.startIdx, gridEndIdx);
    const context: SnippetContextLine[] = [];
    for (let idx = structure.headerStartIdx; idx <= structure.headerEndIdx; idx++) {
      context.push({ line: unit.startLine + idx, text: unit.lines[idx] ?? "" });
    }
    const rowIdx = structure.rows.findIndex((r) => matchIdx >= r.startIdx && matchIdx <= r.endIdx);
    if (rowIdx >= 0) {
      const fromRow = Math.max(0, rowIdx - 2);
      const toRow = Math.min(structure.rows.length - 1, rowIdx + 2);
      const winStart = Math.max(structure.headerEndIdx + 1, structure.rows[fromRow]!.startIdx);
      const winEnd = structure.rows[toRow]!.endIdx;
      for (let idx = winStart; idx <= winEnd; idx++) {
        context.push({ line: unit.startLine + idx, text: unit.lines[idx] ?? "" });
      }
      return context;
    }
  }

  const totalChars = unit.lines.reduce((sum, l) => sum + l.length + 1, 0);
  if (unit.lines.length <= 20 && totalChars <= 1_400) {
    return unit.lines.map((text, idx) => ({ line: unit.startLine + idx, text }));
  }
  const from = Math.max(unit.startLine, matchLine - 3);
  let to = Math.min(unit.endLine, matchLine + 6);
  const lastLine = (unit.lines[to - unit.startLine] ?? "").trim();
  if (to < unit.endLine && (!lastLine || lastLine.length <= 48)) {
    to = Math.min(unit.endLine, to + 4);
  }
  const context: SnippetContextLine[] = [];
  for (let line = from; line <= to; line++) context.push({ line, text: unit.lines[line - unit.startLine] ?? "" });
  return context;
}

/** Compact printable snippet: heading, score, exact read range, and numbered context
 *  lines with ">" on the match line. offset = bodyStartLine - 1 for cached bodies. */
export function snippetBlockText(snippet: RankedSnippet, offset: number, cachePath?: string): string {
  const absStart = snippet.startLine + offset;
  const absEnd = snippet.endLine + offset;
  const selector = cachePath ? ` · ${cachePath}:${absStart}..${absEnd}` : "";
  const head = `### ${snippet.heading || "(root)"} (score ${snippet.score.toFixed(2)} · read lines ${absStart}-${absEnd})${selector}`;
  const context: string[] = [];
  snippet.context.forEach(({ line, text }, idx) => {
    if (idx > 0 && line > snippet.context[idx - 1]!.line + 1) {
      context.push("  ...");
    }
    const marker = line === snippet.matchLine ? ">" : " ";
    const clipped = text.length > 500 ? `${text.slice(0, 497)}…` : text;
    context.push(`  ${marker} ${line + offset} | ${clipped}`);
  });
  return [head, ...context].join("\n");
}

/** Focus index for full-page (<=5K) ranked views: rank, score, heading, read range. */
export function focusIndexText(snippets: RankedSnippet[], offset: number, query: string, cachePath?: string): string {
  const lines = [`Focus (query "${query}") — read the marked sections first:`];
  snippets.forEach((snippet, index) => {
    const absStart = snippet.startLine + offset;
    const absEnd = snippet.endLine + offset;
    const selector = cachePath ? ` · ${cachePath}:${absStart}..${absEnd}` : "";
    lines.push(`${index + 1}. ## ${snippet.heading || "(root)"} (score ${snippet.score.toFixed(2)} · lines ${absStart}-${absEnd})${selector}`);
  });
  return lines.join("\n");
}

/** Rank units from multiple pages in one BM25F corpus so IDF and scores are comparable.
 *  Line ranges stay document-local; zero-score documents never become evidence. */
export function queryDocuments(documents: QueryDocument[], query: string, topN = TOP_N): DocumentQueryRank {
  const units = documents.flatMap((document) =>
    filterSearchableUnits(splitUnits(document.body), query).map((unit) => ({ ...unit, documentId: document.id })),
  );
  const ranked = scoreUnits(units, query);
  const topScore = ranked[0]?.score ?? 0;
  const retried = topScore === 0 ? stemmedRetry(units, query) : ranked;
  const sections = retried.filter((item) => item.score > 0).slice(0, topN).map((item) => ({
    ...toSplitUnit(item.unit),
    documentId: item.unit.documentId!,
    score: item.score,
  }));
  return {
    sections,
    pageTokens: documents.reduce((total, document) => total + estimateTokens(document.body), 0),
    topScore: retried[0]?.score ?? 0,
    notFound: sections.length === 0,
    unitCount: units.length,
    documentCount: documents.length,
  };
}
