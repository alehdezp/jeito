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
  supersededBy?: string;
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
const PRESCRIPTIVE_REJECT_RE = /\b(?:must\s+(?:not|reject|be\s+rejected|fail|refuse)|never(?:\s+(?:coerce|allow|fallback|fall\s+back|accept|convert|permit))?|forbidden|prohibited|shall\s+not|disallow(?:ed|s)?|disabled\s+by\s+default|do\s+not\s+(?!break\b|fail\b|crash\b|drop\b|lose\b|drift\b|regress\b|leak\b|corrupt\b|stall\b|hang\b|block\b|throw\b|error\b)|cannot|refuse(?:d|s)?|reject(?:ed|s)?)\b/i;
const PRESCRIPTIVE_ALLOW_RE = /\b(?:coerce(?:d|s|ing)?|fallback|fall\s+back|allow(?:ed|s)?|accept(?:ed|s)?|permit(?:ted|s)?|auto[- ]?convert(?:ed|s)?|silently\s+(?:convert|coerce|map)|treat\s+as|enabled\s+by\s+default|use\s+by\s+default|must(?:\s+always)?|always|required|shall|mandatory)\b/i;
const STRONG_COERCE_OR_ALLOW_RE = /\b(?:coerce(?:d|s|ing)?|fallback|fall\s+back|allow(?:ed|s)?|accept(?:ed|s)?|permit(?:ted|s)?|auto[- ]?convert(?:ed|s)?|silently\s+(?:convert|coerce|map)|treat\s+as)\b/i;
const STRONG_REJECT_OR_FORBID_RE = /\b(?:must\s+(?:not|reject|be\s+rejected|refuse)|never(?:\s+(?:coerce|allow|fallback|accept|convert))?|forbidden|prohibited|disallow(?:ed|s)?|reject(?:ed|s)?|refuse(?:d|s)?)\b/i;
const NUMERIC_RULE_RE = /\b([A-Za-z_][A-Za-z0-9_.-]{1,40})\s*(?:=|:|cap(?:ped)?\s+at|limit(?:ed)?\s+to|default(?:s)?\s+to|set\s+to|max(?:imum)?(?:\s+of)?|min(?:imum)?(?:\s+of)?)\s*`?(\$?\d[\d_,]*(?:\.\d+)?(?:\s*(?:ms|s|sec|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?|d|days?|kb|mb|gb|k|tokens?|bytes?|%|percent|usd|credits?|x))?)`?/gi;
const UNIT_NUMBER_RE = /(?:\$(\d[\d_,]*(?:\.\d+)?)\b|\b(\d[\d_,]*(?:\.\d+)?)\s*(%|(?:ms|sec|seconds?|min|mins|minutes?|h|hr|hrs|hours?|d|days?|kb|mb|gb|tokens?|bytes?|percent|usd|credits?|retries?|attempts?|hops?)\b))/gi;
const NORMATIVE_NUMERIC_CUE_RE = /\b(?:must|shall|default|defaults|limit|cap|capped|ttl|timeout|budget|threshold|retry|retries|sla|quota|policy|window|retention|max|maximum|min|minimum|enforce)\b/i;
const NON_CONFIG_NUMERIC_KEYS = new Set([
  "line", "lines", "section", "page", "step", "phase", "tier", "wave", "version", "round",
  "turn", "turns", "hits", "matches", "count", "total", "rows", "score", "rank", "bytes",
  "tokens", "files", "items", "errors", "passed", "failed", "elapsed", "latency", "benchmark",
  "sample", "example", "there", "this", "that", "which", "where", "what", "when", "here",
  "only", "with", "from", "over", "under", "about", "around", "after", "before", "between",
  "above", "below", "updated", "created", "date", "status", "schema", "level", "depth", "part",
]);
const GENERIC_CONFLICT_WORDS = new Set([
  "must", "never", "always", "required", "work", "file", "files", "tool", "tools", "code",
  "path", "paths", "test", "tests", "mode", "default", "check", "checks", "only", "when",
  "that", "this", "with", "from", "into", "should", "will", "back", "value", "values",
  "model", "agent", "output", "input", "result", "results", "text", "data", "system", "user",
  "docs", "document", "section", "line", "lines", "run", "runs", "call", "calls", "time",
  "repo", "project", "extension", "package", "error", "errors", "change", "changes",
  "their", "there", "these", "those", "where", "which", "while", "other", "every", "after",
  "before", "under", "first", "about", "through", "between", "across", "using", "local",
]);
const BENCHMARK_GENERIC_UNITS = new Set(["%", "byte", "kb", "mb", "gb", "token"]);

function docSubsystemKey(docPath: string): string | undefined {
  const norm = docPath.replace(/\\/g, "/").replace(/^\.\//, "");
  const m = /^(?:extensions|packages|apps|services)\/([^/]+)\//.exec(norm);
  return m?.[1]?.toLowerCase();
}

function stripFrontmatterAndCodeFences(raw: string): string {
  return raw
    .replace(/^\s*---\r?\n[\s\S]*?\r?\n---\r?\n?/, "")
    .replace(/```[\s\S]*?```/g, " ");
}

function canonicalizeUnit(rawUnit: string): string {
  const u = rawUnit.toLowerCase();
  if (u === "ms") return "ms";
  if (u === "sec" || u === "second" || u === "seconds" || u === "s") return "sec";
  if (u === "m" || u === "min" || u === "mins" || u === "minute" || u === "minutes") return "min";
  if (u === "h" || u === "hr" || u === "hrs" || u === "hour" || u === "hours") return "h";
  if (u === "d" || u === "day" || u === "days") return "d";
  if (u === "%" || u === "percent") return "%";
  if (u === "$" || u === "usd") return "$";
  if (u === "credit" || u === "credits") return "credit";
  return u.replace(/s$/, "");
}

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
  const normalizedPath = String(item?.path ?? "").replace(/\\/g, "/");
  if (
    HISTORICAL_ROLES.has(role)
    || item?.current === false
    || item?.superseded === true
    || Boolean(item?.supersededBy)
    || headMeta.superseded
    || headMeta.nonCurrentRole !== undefined
    || /(?:^|\/)(?:archive|archived|assessments?|deprecated|historical|plans?|superseded|snapshots?)\//i.test(normalizedPath)
    || /(?:^|\/)docs\/assessments\//i.test(normalizedPath)
    || /(?:^|\/)docs\/evolution\//i.test(normalizedPath)
    || /(?:^|\/)(?:CHANGELOG|ROADMAP|WORK-PLAN)\.md$/i.test(normalizedPath)
    || SUPERSEDED_TEXT_RE.test(fullText.slice(0, 600))
  ) {
    return "superseded_historical";
  }
  return "active_normative";
}

function pickBestClaimText(fullText: string, query: string): string {
  const terms = queryTerms(query);
  // Strip leading YAML frontmatter block (`---\n...\n---`) so `tags:`, `title:`, `updated:` never become claims!
  const withoutFrontmatter = fullText.replace(/^\s*---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
  const cleanedLines = withoutFrontmatter
    .split(/\r?\n/)
    .map(l => l.replace(/^#+\s*/, "").replace(/^[-*]\s+/, "").trim())
    .filter(l =>
      l.length >= 12
      && !l.startsWith("```")
      && !l.startsWith("---")
      && !/^!\[[^\]]*\]\([^)]*\)/.test(l)
      && !/^(?:tags|title|description|status|created|updated|owns|related|audience|supersedes|superseded_by|author|date)\s*:/i.test(l),
    );

  if (cleanedLines.length === 0) {
    return withoutFrontmatter.replace(/\s+/g, " ").trim().slice(0, 260);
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
    if (STRONG_COERCE_OR_ALLOW_RE.test(line) || STRONG_REJECT_OR_FORBID_RE.test(line)) score += 3;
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

const CODE_OR_QUOTED_TOKEN_RE = /`([^`\r\n]{1,48})`|'([^'\r\n]{1,32})'|"([^"\r\n]{1,32})"/g;
const IGNORED_CODE_TOKENS = new Set(["the", "and", "for", "with", "from", "into", "this", "that", "see", "note"]);

function extractCodeAndQuotedTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  CODE_OR_QUOTED_TOKEN_RE.lastIndex = 0;
  for (const m of text.matchAll(CODE_OR_QUOTED_TOKEN_RE)) {
    const raw = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (!raw) continue;
    const stripped = raw.replace(/^['"`]+|['"`]+$/g, "").trim().toLowerCase();
    if (
      stripped.length >= 2
      && stripped.length <= 40
      && !IGNORED_CODE_TOKENS.has(stripped)
      && !GENERIC_CONFLICT_WORDS.has(stripped)
      && !/[\\/]|\.(?:ts|tsx|js|jsx|mjs|cjs|rs|go|py|md|json|yaml|yml)$/i.test(stripped)
      && /[a-z0-9]/i.test(stripped)
    ) {
      tokens.add(stripped);
    }
    // Also extract nested inner quoted literals inside backticks like `` `'NO'` `` or `` `country: false` ``
    for (const inner of raw.matchAll(/['"]([A-Za-z0-9_.-]{2,32})['"]|\b(true|false|null|undefined|nan)\b/gi)) {
      const tok = (inner[1] ?? inner[2] ?? "").toLowerCase();
      if (tok.length >= 2 && !IGNORED_CODE_TOKENS.has(tok)) tokens.add(tok);
    }
  }
  return tokens;
}

interface DirectiveSentence {
  text: string;
  polarity: "pos" | "neg";
  strongAllow: boolean;
  strongReject: boolean;
  codeTokens: Set<string>;
  terms: Set<string>;
}

function extractDirectiveSentences(fullText: string): DirectiveSentence[] {
  const body = fullText.replace(/^\s*---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
  const lines = body
    .split(/\r?\n/)
    .map(l => l.replace(/^#+\s*/, "").replace(/^[-*]\s+/, "").trim())
    .filter(l =>
      l.length >= 10
      && !l.startsWith("```")
      && !l.startsWith("---")
      && !l.startsWith("|")
      && !/^(?:tags|title|description|status|created|updated|owns|related|audience|supersedes|superseded_by|author|date)\s*:/i.test(l),
    );
  const out: DirectiveSentence[] = [];
  for (const line of lines) {
    const isNeg = PRESCRIPTIVE_REJECT_RE.test(line);
    const isPos = !isNeg && PRESCRIPTIVE_ALLOW_RE.test(line);
    if (!isNeg && !isPos) continue;
    out.push({
      text: line.slice(0, 260),
      polarity: isNeg ? "neg" : "pos",
      strongAllow: !isNeg && STRONG_COERCE_OR_ALLOW_RE.test(line),
      strongReject: isNeg && STRONG_REJECT_OR_FORBID_RE.test(line),
      codeTokens: extractCodeAndQuotedTokens(line),
      terms: new Set(queryTerms(line)),
    });
  }
  return out;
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
      ...(item?.supersededBy ? { supersededBy: String(item.supersededBy) } : {}),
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
  const seenConflictTopicKeys = new Set<string>();
  const qTerms = new Set(queryTerms(query));
  const MAX_CONFLICTS = 12;

  for (let i = 0; i < activeNormative.length; i++) {
    if (conflicts.length >= MAX_CONFLICTS) break;
    for (let j = i + 1; j < activeNormative.length; j++) {
      if (conflicts.length >= MAX_CONFLICTS) break;
      const a = activeNormative[i]!;
      const b = activeNormative[j]!;
      if (a.readSelector === b.readSelector) continue;
      // Never fabricate cross-doc conflicts between two sections of the same document
      // or between two unrelated sub-packages/extensions.
      if (a.path && b.path && a.path === b.path) continue;
      const subA = docSubsystemKey(a.path);
      const subB = docSubsystemKey(b.path);
      if (subA && subB && subA !== subB) continue;
      const textA = stripFrontmatterAndCodeFences(fullTextByClaim.get(a) ?? a.claim);
      const textB = stripFrontmatterAndCodeFences(fullTextByClaim.get(b) ?? b.claim);

      // 1a. Named key-value numerical conflicts (e.g. timeout = 30s vs timeout = 60s)
      const valsA = new Map<string, string>();
      NUMERIC_RULE_RE.lastIndex = 0;
      for (const m of textA.matchAll(NUMERIC_RULE_RE)) {
        const key = m[1]!.toLowerCase();
        if (key.length >= 3 && !NON_CONFIG_NUMERIC_KEYS.has(key) && !/^\d/.test(key)) {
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
          const topicKey = `num:${key}`;
          if (!seenConflictKeys.has(dedupeKey) && !seenConflictTopicKeys.has(topicKey)) {
            seenConflictKeys.add(dedupeKey);
            seenConflictTopicKeys.add(topicKey);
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

      // 1b. Normative sentence-level quantitative conflicts on the exact same query-relevant subject
      if (!foundKeyConflict) {
        const extractNormativeUnitSentences = (txt: string) => {
          const out: Array<{ line: string; terms: Set<string>; units: Map<string, Set<string>> }> = [];
          for (const rawLine of txt.split(/\r?\n/)) {
            const line = rawLine.trim();
            if (line.length < 12 || !NORMATIVE_NUMERIC_CUE_RE.test(line)) continue;
            UNIT_NUMBER_RE.lastIndex = 0;
            const units = new Map<string, Set<string>>();
            for (const m of line.matchAll(UNIT_NUMBER_RE)) {
              const isDollar = m[1] !== undefined;
              const numStr = normalizeUnitVal(isDollar ? m[1]! : m[2]!);
              const unit = isDollar ? "$" : canonicalizeUnit(m[3]!);
              if (!units.has(unit)) units.set(unit, new Set());
              units.get(unit)!.add(numStr);
            }
            if (units.size === 0) continue;
            const terms = new Set(queryTerms(line).filter(t => t.length >= 4 && !GENERIC_CONFLICT_WORDS.has(t)));
            if (terms.size >= 2) out.push({ line, terms, units });
          }
          return out;
        };
        const normA = extractNormativeUnitSentences(textA);
        const normB = extractNormativeUnitSentences(textB);
        let foundUnitConflict = false;
        for (const sA of normA) {
          if (foundUnitConflict) break;
          for (const sB of normB) {
            if (foundUnitConflict) break;
            const sharedDomain = [...sA.terms].filter(t => sB.terms.has(t));
            const sharedQueryTerms = sharedDomain.filter(t => qTerms.has(t));
            if (sharedDomain.length < 2 || (qTerms.size > 0 && sharedQueryTerms.length < 1)) continue;
            for (const [unit, setB] of sB.units) {
              const setA = sA.units.get(unit);
              if (!setA) continue;
              if (BENCHMARK_GENERIC_UNITS.has(unit) && sharedQueryTerms.length < 2) continue;
              const onlyA = [...setA].filter(v => !setB.has(v));
              const onlyB = [...setB].filter(v => !setA.has(v));
              if (onlyA.length > 0 && onlyB.length > 0) {
                const valA = onlyA[0]!;
                const valB = onlyB[0]!;
                const subject = sharedQueryTerms[0] ?? sharedDomain[0]!;
                const key = `${subject}:${unit}`;
                const dedupeKey = [a.readSelector, b.readSelector, `unit:${unit}`].sort().join("\0");
                const topicKey = `unit:${key}`;
                if (!seenConflictKeys.has(dedupeKey) && !seenConflictTopicKeys.has(topicKey)) {
                  seenConflictKeys.add(dedupeKey);
                  seenConflictTopicKeys.add(topicKey);
                  const fmtVal = (v: string) => (unit === "$" ? `$${v}` : `${v}${unit}`);
                  conflicts.push({
                    kind: "numerical_conflict",
                    key,
                    reason: `Conflicting ${unit} values on '${subject}': ${fmtVal(valA)} vs ${fmtVal(valB)}`,
                    claimA: { path: a.path, readSelector: a.readSelector, lines: a.lines, claim: sA.line.slice(0, 260) },
                    claimB: { path: b.path, readSelector: b.readSelector, lines: b.lines, claim: sB.line.slice(0, 260) },
                  });
                  foundUnitConflict = true;
                  break;
                }
              }
            }
          }
        }
      }

      // 2. Direct prescriptive polarity conflict across active docs:
      //    (`must reject / never coerce / forbidden / must not` vs `coerce / allow / fallback / must`)
      //    strictly requiring shared code/quoted tokens OR a strong opposing allow/reject pair on shared domain terms.
      const directivesA = extractDirectiveSentences(textA);
      const directivesB = extractDirectiveSentences(textB);
      let matchedRuleConflict: { key: string; claimAText: string; claimBText: string } | undefined;
      for (const sA of directivesA) {
        if (matchedRuleConflict) break;
        for (const sB of directivesB) {
          if (sA.polarity === sB.polarity) continue;
          const sharedTokens = [...sA.codeTokens].filter(t => sB.codeTokens.has(t));
          const sharedDomain = [...sA.terms].filter(
            t => sB.terms.has(t) && !GENERIC_CONFLICT_WORDS.has(t) && (qTerms.has(t) || t.length >= 5),
          );
          const hasStrongPair =
            (sA.strongAllow && sB.strongReject) || (sB.strongAllow && sA.strongReject);
          const hasQueryOverlap =
            qTerms.size === 0
            || sharedDomain.some(t => qTerms.has(t))
            || sharedTokens.some(t => qTerms.has(t));
          const isTokenConflict =
            (sharedTokens.length >= 2 && hasStrongPair)
            || (hasQueryOverlap && (sharedTokens.length >= 2 || (sharedTokens.length >= 1 && hasStrongPair)));
          const isStrongDomainConflict =
            hasStrongPair
            && (sharedDomain.length >= 3 || (sharedTokens.length >= 1 && sharedDomain.length >= 2))
            && (qTerms.size === 0 || sharedDomain.some(t => qTerms.has(t)));
          if (isTokenConflict || isStrongDomainConflict) {
            const keyParts = [...new Set([...sharedTokens, ...sharedDomain])].slice(0, 3);
            matchedRuleConflict = {
              key: keyParts.join("+"),
              claimAText: sA.text,
              claimBText: sB.text,
            };
            break;
          }
        }
      }
      if (matchedRuleConflict) {
        const dedupeKey = [a.readSelector, b.readSelector, "rule"].sort().join("\0");
        const topicKey = `rule:${matchedRuleConflict.key}`;
        if (!seenConflictKeys.has(dedupeKey) && !seenConflictTopicKeys.has(topicKey)) {
          seenConflictKeys.add(dedupeKey);
          seenConflictTopicKeys.add(topicKey);
          conflicts.push({
            kind: "rule_conflict",
            key: matchedRuleConflict.key,
            reason: `Opposing normative directives on '${matchedRuleConflict.key}'`,
            claimA: { path: a.path, readSelector: a.readSelector, lines: a.lines, claim: matchedRuleConflict.claimAText },
            claimB: { path: b.path, readSelector: b.readSelector, lines: b.lines, claim: matchedRuleConflict.claimBText },
          });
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
  closureHeader?: string;
}

function collapseArchivalCatalogClusters(items: readonly DocsClaimItem[]): Array<{ kind: "item"; item: DocsClaimItem } | { kind: "cluster"; label: string; count: number; sample: DocsClaimItem }> {
  // Group repetitive archival/catalog clusters (e.g. `catalog/legacy-sku-001.md..010.md`) so real ADRs never truncate!
  const clusterKey = (p: string): string | null => {
    const norm = p.replace(/\\/g, "/");
    const m = /^((?:[^/]+\/)*(?:catalog|archive|archived|legacy|skus?)\/[^/]*?)(?:[-_]?\d+)\.[^.]+$/i.exec(norm);
    if (m) return `${m[1]}*`;
    const m2 = /^((?:[^/]+\/)*catalog\/)[^/]+$/i.exec(norm);
    if (m2) return `${m2[1]}*`;
    return null;
  };
  const buckets = new Map<string, DocsClaimItem[]>();
  for (const item of items) {
    const ck = clusterKey(item.path);
    if (ck) {
      const arr = buckets.get(ck) ?? [];
      arr.push(item);
      buckets.set(ck, arr);
    }
  }
  const emittedClusters = new Set<string>();
  const out: Array<{ kind: "item"; item: DocsClaimItem } | { kind: "cluster"; label: string; count: number; sample: DocsClaimItem }> = [];
  for (const item of items) {
    const ck = clusterKey(item.path);
    if (ck && (buckets.get(ck)?.length ?? 0) >= 3) {
      if (!emittedClusters.has(ck)) {
        emittedClusters.add(ck);
        const group = buckets.get(ck)!;
        out.push({ kind: "cluster", label: ck, count: group.length, sample: group[0]! });
      }
      continue;
    }
    out.push({ kind: "item", item });
  }
  return out;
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
    ...(options.closureHeader ? [options.closureHeader] : []),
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
    const collapsedSup = collapseArchivalCatalogClusters(ledger.supersededHistorical);
    // Put non-cluster real ADRs/docs ahead of collapsed archival catalog clusters so ADRs never get truncated!
    const orderedSup = [
      ...collapsedSup.filter(e => e.kind === "item"),
      ...collapsedSup.filter(e => e.kind === "cluster"),
    ];
    for (const entry of orderedSup.slice(0, maxSuperseded)) {
      if (entry.kind === "cluster") {
        out.push(`- ${entry.label} (${entry.count} collapsed archival/catalog items — pass glob:"!catalog/**" to exclude)`);
      } else {
        const item = entry.item;
        const supTag = item.supersededBy ? ` → superseded by ${item.supersededBy}` : "";
        out.push(`- ${item.readSelector}${item.lines ? ` (${item.lines})` : ""} [${item.authorityRole}${supTag}]: ${trimClaim(item.claim)}`);
      }
    }
    if (orderedSup.length > maxSuperseded) {
      out.push(`… ${orderedSup.length - maxSuperseded} more superseded claim(s) omitted for reply budget`);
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
