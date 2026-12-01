// `docs_search({ query, view: "claims" })` (`Opus C4`):
// Groups retrieved doc + `.cache/web/` chunks into a structured Claims Ledger:
//   - activeNormative claims
//   - supersededHistorical claims
//   - untrustedWeb claims
//   - explicit numerical/rule conflicts across active docs!

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

import { extractDocStatusMetadata, queryTerms } from "./docs-primitives.ts";

export interface DocsClaimItem {
  path: string;
  readSelector: string;
  title: string;
  lines: string;
  authorityRole: string;
  category: "active_normative" | "superseded_historical" | "untrusted_web";
  claim: string;
  score: number;
  sourceUrl?: string;
  fetchedAt?: string;
  untrustedBadge?: string;
}

export interface DocsClaimConflict {
  kind: "numerical_conflict" | "rule_conflict";
  key: string;
  reason: string;
  claimA: { path: string; readSelector: string; lines: string; claim: string };
  claimB: { path: string; readSelector: string; lines: string; claim: string };
}

export interface DocsClaimsLedger {
  query: string;
  activeNormative: DocsClaimItem[];
  supersededHistorical: DocsClaimItem[];
  untrustedWeb: DocsClaimItem[];
  conflicts: DocsClaimConflict[];
}

const HISTORICAL_ROLES = new Set([
  "historical",
  "historical_plan",
  "implementation_or_historical_plan",
  "deprecated",
  "plan",
  "superseded",
  "archive",
]);

const SUPERSEDED_TEXT_RE = /\b(?:superseded(?:\s+by)?|deprecated|historical\s+only|retired|obsolete|status:\s*(?:superseded|deprecated|historical|archived))\b/i;
const POSITIVE_RULE_RE = /\b(?:must(?:\s+always)?|always|required|shall|mandatory|enabled\s+by\s+default|allow(?:ed|s)?|use\s+by\s+default)\b/i;
const NEGATIVE_RULE_RE = /\b(?:must\s+not|never|forbidden|prohibited|shall\s+not|disallowed|disabled\s+by\s+default|do\s+not|cannot|refuse(?:d|s)?)\b/i;
const NUMERIC_RULE_RE = /\b([A-Za-z_][A-Za-z0-9_.-]{1,40})\s*(?:=|:|is|are|cap(?:ped)?\s+at|limit(?:ed)?\s+to|default(?:s)?\s+to|set\s+to|max(?:imum)?|min(?:imum)?)\s*`?(\d[\d_,]*(?:\.\d+)?(?:\s*(?:ms|s|sec|seconds?|m|min|minutes?|h|hours?|kb|mb|gb|k|tokens?|lines?|bytes?|%|x))?)`?/gi;
const UNIT_NUMBER_RE = /\b(\d[\d_,]*(?:\.\d+)?)\s*(ms|s|sec|seconds?|min|minutes?|kb|mb|gb|tokens?|lines?|bytes?|%|retries?|attempts?|hops?)\b/gi;

function isContainedWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function extractSectionBodyAndHead(canonicalDocsRoot: string, item: any): { body: string; docHead: string } {
  const snippet = typeof item?.snippet === "string" ? item.snippet : "";
  const docPath = typeof item?.path === "string" ? item.path : "";
  const startLine = Number(item?.startLine ?? 0);
  const endLine = Number(item?.endLine ?? 0);
  if (docPath) {
    try {
      const resolvedRoot = (() => {
        try { return realpathSync(canonicalDocsRoot); } catch { return resolve(canonicalDocsRoot); }
      })();
      const absCandidate = resolve(resolvedRoot, docPath);
      const abs = existsSync(absCandidate)
        ? (() => { try { return realpathSync(absCandidate); } catch { return absCandidate; } })()
        : absCandidate;
      const webCacheRoot = resolve(resolvedRoot, ".cache", "web");
      const allowed = isContainedWithin(resolvedRoot, abs) || isContainedWithin(webCacheRoot, abs);
      if (!allowed) return { body: snippet, docHead: "" };
      const raw = readFileSync(abs, "utf8");
      const docHead = raw.slice(0, 1600);
      if (startLine >= 1 && endLine >= startLine && endLine - startLine <= 120) {
        const lines = raw.replace(/\r\n?/g, "\n").split("\n");
        const slice = lines.slice(startLine - 1, endLine).join("\n").trim();
        if (slice) return { body: slice, docHead };
      }
      return { body: snippet, docHead };
    } catch {}
  }
  return { body: snippet, docHead: "" };
}

function classifyClaimCategory(item: any, fullText: string, docHead = ""): DocsClaimItem["category"] {
  const role = String(item?.authorityRole ?? "").toLowerCase();
  const origin = String(item?.origin ?? "").toLowerCase();
  if (
    origin === "web_cache"
    || role === "untrusted_web"
    || Boolean(item?.untrustedBadge)
    || String(item?.path ?? "").includes(".cache/web/")
  ) {
    return "untrusted_web";
  }
  const headMeta = extractDocStatusMetadata(docHead || String(item?.frontmatter?.text ?? ""));
  if (
    HISTORICAL_ROLES.has(role)
    || item?.current === false
    || item?.superseded === true
    || headMeta.superseded
    || headMeta.nonCurrentRole !== undefined
    || /(?:^|\/)(?:archive|archived|deprecated|historical|plans?)\//i.test(String(item?.path ?? ""))
    || SUPERSEDED_TEXT_RE.test(fullText.slice(0, 600))
  ) {
    return "superseded_historical";
  }
  return "active_normative";
}

function pickBestClaimText(fullText: string, query: string): string {
  const terms = queryTerms(query);
  const cleanedLines = fullText
    .split(/\r?\n/)
    .map(l => l.replace(/^#+\s*/, "").replace(/^[-*]\s+/, "").trim())
    .filter(l => l.length >= 12 && !l.startsWith("```") && !l.startsWith("---"));

  if (cleanedLines.length === 0) {
    return fullText.replace(/\s+/g, " ").trim().slice(0, 260);
  }

  let bestLine = cleanedLines[0]!;
  let bestScore = -1;
  for (const line of cleanedLines) {
    const lower = line.toLowerCase();
    let score = 0;
    for (const t of terms) {
      if (lower.includes(t)) score += 2;
    }
    if (POSITIVE_RULE_RE.test(line) || NEGATIVE_RULE_RE.test(line)) score += 3;
    if (NUMERIC_RULE_RE.test(line)) score += 3;
    NUMERIC_RULE_RE.lastIndex = 0;
    if (score > bestScore) {
      bestScore = score;
      bestLine = line;
    }
  }
  return bestLine.slice(0, 260);
}

function normalizeUnitVal(raw: string): string {
  return raw.replace(/[_\s,]+/g, "").toLowerCase();
}

export function buildDocsClaimsLedger(
  query: string,
  items: readonly any[],
  canonicalDocsRoot: string,
): DocsClaimsLedger {
  const activeNormative: DocsClaimItem[] = [];
  const supersededHistorical: DocsClaimItem[] = [];
  const untrustedWeb: DocsClaimItem[] = [];
  const fullTextByClaim = new Map<DocsClaimItem, string>();

  for (const item of items) {
    const { body: fullText, docHead } = extractSectionBodyAndHead(canonicalDocsRoot, item);
    const category = classifyClaimCategory(item, fullText, docHead);
    const claimText = pickBestClaimText(fullText || String(item?.snippet ?? ""), query);
    const lines = item?.startLine && item?.endLine ? `L${item.startLine}..${item.endLine}` : "";
    const entry: DocsClaimItem = {
      path: String(item?.path ?? ""),
      readSelector: String(item?.readSelector ?? item?.selector ?? ""),
      title: String(item?.label ?? item?.title ?? ""),
      lines,
      authorityRole: String(item?.authorityRole ?? (category === "untrusted_web" ? "untrusted_web" : "current")),
      category,
      claim: claimText,
      score: Number.isFinite(item?.finalScore) ? Number(Number(item.finalScore).toFixed(4)) : 0,
      ...(item?.sourceUrl ? { sourceUrl: String(item.sourceUrl) } : {}),
      ...(item?.fetchedAt ? { fetchedAt: String(item.fetchedAt) } : {}),
      ...(item?.untrustedBadge ? { untrustedBadge: String(item.untrustedBadge) } : {}),
    };
    fullTextByClaim.set(entry, fullText || claimText);
    if (category === "untrusted_web") untrustedWeb.push(entry);
    else if (category === "superseded_historical") supersededHistorical.push(entry);
    else activeNormative.push(entry);
  }

  // Detect explicit numerical & rule conflicts across active normative claims!
  const conflicts: DocsClaimConflict[] = [];
  const seenConflictKeys = new Set<string>();
  const qTerms = new Set(queryTerms(query));

  for (let i = 0; i < activeNormative.length; i++) {
    for (let j = i + 1; j < activeNormative.length; j++) {
      const a = activeNormative[i]!;
      const b = activeNormative[j]!;
      if (a.readSelector === b.readSelector) continue;
      const textA = fullTextByClaim.get(a) ?? a.claim;
      const textB = fullTextByClaim.get(b) ?? b.claim;

      // 1a. Named key-value numerical conflicts (e.g. timeout = 30s vs timeout = 60s)
      const valsA = new Map<string, string>();
      NUMERIC_RULE_RE.lastIndex = 0;
      for (const m of textA.matchAll(NUMERIC_RULE_RE)) {
        const key = m[1]!.toLowerCase();
        if (key.length >= 2 && !["line", "lines", "section", "page", "step", "phase"].includes(key)) {
          valsA.set(key, normalizeUnitVal(m[2]!));
        }
      }
      NUMERIC_RULE_RE.lastIndex = 0;
      let foundKeyConflict = false;
      for (const m of textB.matchAll(NUMERIC_RULE_RE)) {
        const key = m[1]!.toLowerCase();
        const valB = normalizeUnitVal(m[2]!);
        const valA = valsA.get(key);
        if (valA && valA !== valB) {
          const dedupeKey = [a.readSelector, b.readSelector, `num:${key}`].sort().join("\0");
          if (!seenConflictKeys.has(dedupeKey)) {
            seenConflictKeys.add(dedupeKey);
            conflicts.push({
              kind: "numerical_conflict",
              key,
              reason: `Conflicting values for '${key}': ${valA} vs ${valB}`,
              claimA: { path: a.path, readSelector: a.readSelector, lines: a.lines, claim: a.claim },
              claimB: { path: b.path, readSelector: b.readSelector, lines: b.lines, claim: b.claim },
            });
            foundKeyConflict = true;
          }
        }
      }

      // 1b. Same-unit quantitative conflict on shared topic (e.g. "30s" vs "90s" for retry/timeout)
      if (!foundKeyConflict) {
        const unitsA = new Map<string, string>();
        UNIT_NUMBER_RE.lastIndex = 0;
        for (const m of textA.matchAll(UNIT_NUMBER_RE)) {
          const unit = m[2]!.toLowerCase().replace(/s$/, "");
          unitsA.set(unit, normalizeUnitVal(m[1]!));
        }
        UNIT_NUMBER_RE.lastIndex = 0;
        const termsA = new Set(queryTerms(textA));
        const termsB = new Set(queryTerms(textB));
        const sharedTopic = [...termsA].filter(t => termsB.has(t) && (qTerms.has(t) || t.length >= 4));
        if (sharedTopic.length >= 1) {
          for (const m of textB.matchAll(UNIT_NUMBER_RE)) {
            const unit = m[2]!.toLowerCase().replace(/s$/, "");
            const valB = normalizeUnitVal(m[1]!);
            const valA = unitsA.get(unit);
            if (valA && valA !== valB) {
              const key = `${sharedTopic[0]}:${unit}`;
              const dedupeKey = [a.readSelector, b.readSelector, `unit:${unit}`].sort().join("\0");
              if (!seenConflictKeys.has(dedupeKey)) {
                seenConflictKeys.add(dedupeKey);
                conflicts.push({
                  kind: "numerical_conflict",
                  key,
                  reason: `Conflicting ${unit} values on '${sharedTopic[0]}': ${valA}${unit} vs ${valB}${unit}`,
                  claimA: { path: a.path, readSelector: a.readSelector, lines: a.lines, claim: a.claim },
                  claimB: { path: b.path, readSelector: b.readSelector, lines: b.lines, claim: b.claim },
                });
                break;
              }
            }
          }
        }
      }

      // 2. Explicit modal rule polarity conflict on shared topic (`must` vs `must not` / `never`)
      const aNeg = NEGATIVE_RULE_RE.test(a.claim);
      const aPos = !aNeg && POSITIVE_RULE_RE.test(a.claim);
      const bNeg = NEGATIVE_RULE_RE.test(b.claim);
      const bPos = !bNeg && POSITIVE_RULE_RE.test(b.claim);
      if ((aPos && bNeg) || (aNeg && bPos)) {
        const termsA = new Set(queryTerms(a.claim));
        const termsB = new Set(queryTerms(b.claim));
        const shared = [...termsA].filter(t => termsB.has(t) && (qTerms.has(t) || t.length >= 4));
        if (shared.length >= 1) {
          const key = shared.slice(0, 3).join("+");
          const dedupeKey = [a.readSelector, b.readSelector, "rule"].sort().join("\0");
          if (!seenConflictKeys.has(dedupeKey)) {
            seenConflictKeys.add(dedupeKey);
            conflicts.push({
              kind: "rule_conflict",
              key,
              reason: `Opposing normative directives on '${key}'`,
              claimA: { path: a.path, readSelector: a.readSelector, lines: a.lines, claim: a.claim },
              claimB: { path: b.path, readSelector: b.readSelector, lines: b.lines, claim: b.claim },
            });
          }
        }
      }
    }
  }

  return {
    query,
    activeNormative,
    supersededHistorical,
    untrustedWeb,
    conflicts,
  };
}

export interface FormatDocsClaimsOptions {
  maxConflicts?: number;
  maxActive?: number;
  maxSuperseded?: number;
  maxWeb?: number;
  maxClaimChars?: number;
}

export function formatDocsClaimsLedger(ledger: DocsClaimsLedger, options: FormatDocsClaimsOptions = {}): string {
  const maxConflicts = options.maxConflicts ?? ledger.conflicts.length;
  const maxActive = options.maxActive ?? 12;
  const maxSuperseded = options.maxSuperseded ?? 8;
  const maxWeb = options.maxWeb ?? 8;
  const maxClaimChars = options.maxClaimChars ?? 260;
  const trimClaim = (s: string) => (s.length > maxClaimChars ? `${s.slice(0, Math.max(12, maxClaimChars - 1))}…` : s);

  const out: string[] = [
    `Claims Ledger: "${ledger.query}" · active=${ledger.activeNormative.length} · superseded=${ledger.supersededHistorical.length} · web=${ledger.untrustedWeb.length} · conflicts=${ledger.conflicts.length}`,
  ];

  if (ledger.conflicts.length > 0 && maxConflicts > 0) {
    out.push("", "### Conflicts Across Active Docs");
    for (const [idx, c] of ledger.conflicts.slice(0, maxConflicts).entries()) {
      out.push(
        `${idx + 1}. [${c.kind}] ${c.reason}`,
        `   A: ${c.claimA.readSelector}${c.claimA.lines ? ` (${c.claimA.lines})` : ""} — ${trimClaim(c.claimA.claim)}`,
        `   B: ${c.claimB.readSelector}${c.claimB.lines ? ` (${c.claimB.lines})` : ""} — ${trimClaim(c.claimB.claim)}`,
      );
    }
    if (ledger.conflicts.length > maxConflicts) {
      out.push(`… ${ledger.conflicts.length - maxConflicts} more conflict(s) omitted for reply budget`);
    }
  }

  out.push("", "### Active Normative Claims");
  if (ledger.activeNormative.length === 0) {
    out.push("- (none)");
  } else {
    for (const item of ledger.activeNormative.slice(0, maxActive)) {
      out.push(`- ${item.readSelector}${item.lines ? ` (${item.lines})` : ""} [${item.authorityRole}]: ${trimClaim(item.claim)}`);
    }
    if (ledger.activeNormative.length > maxActive) {
      out.push(`… ${ledger.activeNormative.length - maxActive} more active claim(s) omitted for reply budget`);
    }
  }

  if (ledger.supersededHistorical.length > 0 && maxSuperseded > 0) {
    out.push("", "### Superseded / Historical Claims");
    for (const item of ledger.supersededHistorical.slice(0, maxSuperseded)) {
      out.push(`- ${item.readSelector}${item.lines ? ` (${item.lines})` : ""} [${item.authorityRole}]: ${trimClaim(item.claim)}`);
    }
    if (ledger.supersededHistorical.length > maxSuperseded) {
      out.push(`… ${ledger.supersededHistorical.length - maxSuperseded} more superseded claim(s) omitted for reply budget`);
    }
  }

  if (ledger.untrustedWeb.length > 0 && maxWeb > 0) {
    out.push("", "### Untrusted Web Claims");
    for (const item of ledger.untrustedWeb.slice(0, maxWeb)) {
      const badge = item.untrustedBadge ? `${item.untrustedBadge} ` : "[UNTRUSTED WEB] ";
      const src = item.sourceUrl ? ` (${item.sourceUrl})` : "";
      out.push(`- ${badge}${item.readSelector}${src}: ${trimClaim(item.claim)}`);
    }
    if (ledger.untrustedWeb.length > maxWeb) {
      out.push(`… ${ledger.untrustedWeb.length - maxWeb} more web claim(s) omitted for reply budget`);
    }
  }

  return out.join("\n");
}
