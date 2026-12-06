// Primary-source escalation for exact-specification / normative lookups and repeated topic searches.
// Pure deterministic detection + canonical URL resolution — zero extra network calls, zero LLM middleman.
import type { SearchResult } from "./types.ts";

export interface PrimarySourceCandidate {
  url: string;
  label: string;
  source: "canonical" | "result";
}

export interface PrimarySourceEscalation {
  reason: "spec_lookup" | "repeated_topic" | "spec_and_repeated";
  specIds: string[];
  primaryUrls: PrimarySourceCandidate[];
  repeatCount?: number;
  fetchSuggestion: {
    urls: string;
    query_terms: string;
  };
  comments: string[];
}

interface TopicRecord {
  query: string;
  tokens: Set<string>;
  specIds: Set<string>;
  topUrl?: string;
}

export interface TopicHistory {
  records: TopicRecord[];
}

const MAX_TOPIC_HISTORY = 24;

const TOPIC_STOP = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "can", "do", "does", "for",
  "from", "get", "how", "in", "into", "is", "it", "its", "of", "on", "or",
  "spec", "specification", "standard", "that", "the", "this", "to", "what",
  "when", "where", "which", "with",
]);

const WHATWG_STANDARDS: ReadonlyArray<{ pattern: RegExp; url: string; label: string; id: string }> = [
  { pattern: /\bwhatwg\b.*\bfetch\b|\bfetch\s+(?:living\s+)?standard\b/i, url: "https://fetch.spec.whatwg.org/", label: "WHATWG Fetch Living Standard", id: "WHATWG-FETCH" },
  { pattern: /\bwhatwg\b.*\burl\b|\burl\s+(?:living\s+)?standard\b/i, url: "https://url.spec.whatwg.org/", label: "WHATWG URL Living Standard", id: "WHATWG-URL" },
  { pattern: /\bwhatwg\b.*\bhtml\b|\bhtml\s+(?:living\s+)?standard\b/i, url: "https://html.spec.whatwg.org/multipage/", label: "WHATWG HTML Living Standard", id: "WHATWG-HTML" },
  { pattern: /\bwhatwg\b.*\bstreams\b|\bstreams\s+(?:living\s+)?standard\b/i, url: "https://streams.spec.whatwg.org/", label: "WHATWG Streams Living Standard", id: "WHATWG-STREAMS" },
  { pattern: /\bwhatwg\b.*\bdom\b|\bdom\s+(?:living\s+)?standard\b/i, url: "https://dom.spec.whatwg.org/", label: "WHATWG DOM Living Standard", id: "WHATWG-DOM" },
  { pattern: /\bwhatwg\b.*\bencoding\b|\bencoding\s+(?:living\s+)?standard\b/i, url: "https://encoding.spec.whatwg.org/", label: "WHATWG Encoding Living Standard", id: "WHATWG-ENCODING" },
];

/** Authoritative primary-source hosts ranked above secondary blogs/aggregators. */
const PRIMARY_HOST_PRIORITY: ReadonlyArray<{ match: (host: string, path: string) => boolean; score: number; label: string }> = [
  { match: (h) => h === "www.rfc-editor.org" || h === "rfc-editor.org", score: 100, label: "RFC Editor" },
  { match: (h) => h === "datatracker.ietf.org" || h === "www.ietf.org", score: 95, label: "IETF" },
  { match: (h) => h.endsWith(".spec.whatwg.org") || h === "www.w3.org" || h === "w3c.github.io", score: 92, label: "W3C/WHATWG" },
  { match: (h) => h === "tc39.es" || h === "ecma-international.org" || h === "www.ecma-international.org", score: 90, label: "TC39/ECMA" },
  { match: (h) => h === "spec.openapis.org" || h === "json-schema.org" || h === "unicode.org" || h === "www.unicode.org", score: 88, label: "Official Spec" },
  { match: (h) => h === "pubs.opengroup.org" || h === "man7.org" || h === "csrc.nist.gov", score: 86, label: "Official Standard" },
  { match: (h) => h === "developer.mozilla.org" || h === "docs.rs" || h === "doc.rust-lang.org" || h === "docs.python.org" || h === "nodejs.org" || h === "pkg.go.dev", score: 82, label: "Official Docs" },
  { match: (h, p) => h === "raw.githubusercontent.com" || (h === "github.com" && (p.includes("/blob/") || p.includes("/spec") || p.includes("/docs"))), score: 78, label: "Source Spec" },
  { match: (h) => h.startsWith("docs.") || h.endsWith(".readthedocs.io") || h === "learn.microsoft.com", score: 72, label: "Reference Docs" },
];

const STANDARDS_ORG_RE = /\b(?:IETF|W3C|WHATWG|ISO\/IEC(?:\s+\d+)?|ISO\s+\d{3,5}|IEEE\s+\d{3,5}|ECMA-\d+|POSIX|ANSI|FIPS\s+\d+|NIST\s+SP\s+\d+(?:-\d+)?|OpenAPI\s+\d|JSON\s+Schema)\b/i;
const SECTION_OR_TABLE_RE = /(?:\b(?:table|section|sec\.?|appendix|figure)\s+\d+(?:\.\d+)*\b|§\s*\d+(?:\.\d+)*)/i;
const PROTOCOL_RE = /\b(?:QUIC|HTTP\/[123]|HTTP[23]|TLS\s*1\.[23]|DTLS|TCP|UDP|DNS|BGP|WebSocket|gRPC|OAuth\s*2(?:\.\d)?|OIDC|JWT|JWS|JWE|SSH|SMTP|IMAP)\b/i;
const WIRE_CONTRACT_RE = /\b(?:frame|frames|frame\s+type|error\s+code|error\s+codes|status\s+code|status\s+codes|header|headers|table|packet|packets|0-rtt|wire\s+format|transport\s+parameter|transport\s+parameters|alert|cipher|flag|flags|bitfield|opcode|opcodes|tlv|wire)\b/i;
const CLI_OR_VERSIONED_CONTRACT_RE = /(?:--[a-z][a-z0-9-]{1,}\b.*\b(?:flag|flags|option|options|cli|contract|exit\s+code|version|behavior|semantics)\b|\b(?:flag|flags|option|options|cli|exit\s+code)\b.*--[a-z][a-z0-9-]{1,}\b|\bv?\d+\.\d+(?:\.\d+)?\b.*\b(?:api\s+contract|cli\s+flag|error\s+code|status\s+code|wire\s+format|breaking\s+change|schema|spec)\b)/i;

export function createTopicHistory(): TopicHistory {
  return { records: [] };
}

function tokenizeTopic(query: string): Set<string> {
  const cleaned = query
    .replace(/\b-?site:\S+/gi, " ")
    .toLowerCase();
  const matches = cleaned.match(/[a-z0-9][a-z0-9._-]{1,}/g) ?? [];
  const out = new Set<string>();
  for (const raw of matches) {
    const tok = raw.replace(/^[._-]+|[._-]+$/g, "");
    if (tok.length < 2 || TOPIC_STOP.has(tok)) continue;
    out.add(tok);
  }
  return out;
}

/** Canonicalize known HTML/datatracker RFC URLs to verbatim plain-text RFC Editor URLs. */
export function canonicalizeSpecUrl(rawUrl: string): { url: string; rfcNumber?: string; canonicalized: boolean } {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname;
    if (host === "www.rfc-editor.org" || host === "rfc-editor.org" || host === "datatracker.ietf.org" || host === "tools.ietf.org") {
      const m = /\/(?:rfc|doc\/html|html|info)\/rfc(\d{1,5})(?:\.(?:html?|txt|xml))?\/?$/i.exec(path);
      if (m?.[1]) {
        const num = String(Number(m[1]));
        const canonical = `https://www.rfc-editor.org/rfc/rfc${num}.txt`;
        return { url: canonical, rfcNumber: num, canonicalized: canonical !== rawUrl };
      }
    }
    return { url: rawUrl, canonicalized: false };
  } catch {
    return { url: rawUrl, canonicalized: false };
  }
}

function extractSpecReferences(queries: string[]): {
  isSpecQuery: boolean;
  specIds: string[];
  canonicalCandidates: PrimarySourceCandidate[];
} {
  const joined = queries.join(" ");
  const specIds: string[] = [];
  const seenIds = new Set<string>();
  const canonicalCandidates: PrimarySourceCandidate[] = [];
  const seenUrls = new Set<string>();

  const addSpec = (id: string, candidate?: PrimarySourceCandidate) => {
    const normId = id.toUpperCase();
    if (!seenIds.has(normId)) {
      seenIds.add(normId);
      specIds.push(id);
    }
    if (candidate && !seenUrls.has(candidate.url)) {
      seenUrls.add(candidate.url);
      canonicalCandidates.push(candidate);
    }
  };

  // 1. IETF RFC numbers (RFC 9000, RFC9000, rfc-9000)
  for (const m of joined.matchAll(/\bRFC[\s-]?(\d{1,5})\b/gi)) {
    const num = String(Number(m[1]));
    if (!num || num === "0" || num === "NaN") continue;
    addSpec(`RFC ${num}`, {
      url: `https://www.rfc-editor.org/rfc/rfc${num}.txt`,
      label: `RFC ${num} (IETF verbatim text)`,
      source: "canonical",
    });
    if (canonicalCandidates.length >= 3) break;
  }

  // 2. IETF Internet-Drafts (draft-ietf-quic-transport-34)
  for (const m of joined.matchAll(/\b(draft-[a-z0-9]+-[a-z0-9-]+(?:-\d{2})?)\b/gi)) {
    const draft = m[1]!.toLowerCase();
    const versioned = /-\d{2}$/.test(draft);
    addSpec(draft, {
      url: versioned
        ? `https://www.ietf.org/archive/id/${draft}.txt`
        : `https://datatracker.ietf.org/doc/${draft}/`,
      label: `${draft} (IETF draft)`,
      source: "canonical",
    });
    if (canonicalCandidates.length >= 3) break;
  }

  // 3. BCP / STD references
  for (const m of joined.matchAll(/\b(BCP|STD)[\s-]?(\d{1,4})\b/gi)) {
    const kind = m[1]!.toLowerCase();
    const num = String(Number(m[2]));
    if (!num || num === "0") continue;
    addSpec(`${kind.toUpperCase()} ${num}`, {
      url: `https://www.rfc-editor.org/info/${kind}${num}`,
      label: `${kind.toUpperCase()} ${num} (RFC Editor)`,
      source: "canonical",
    });
  }

  // 4. WHATWG Living Standards
  for (const entry of WHATWG_STANDARDS) {
    if (entry.pattern.test(joined)) {
      addSpec(entry.id, { url: entry.url, label: entry.label, source: "canonical" });
    }
  }

  // 5. General normative / wire-contract / section-table / CLI-flag signals
  const hasOrg = STANDARDS_ORG_RE.test(joined);
  const hasSectionOrTable = SECTION_OR_TABLE_RE.test(joined);
  const hasProtocolContract = PROTOCOL_RE.test(joined) && (WIRE_CONTRACT_RE.test(joined) || hasSectionOrTable);
  const hasCliOrVersionContract = CLI_OR_VERSIONED_CONTRACT_RE.test(joined);

  if (hasOrg && specIds.length === 0) {
    const m = STANDARDS_ORG_RE.exec(joined);
    if (m?.[0]) addSpec(m[0].trim());
  }

  const isSpecQuery =
    canonicalCandidates.length > 0
    || hasOrg
    || hasProtocolContract
    || hasCliOrVersionContract
    || (hasSectionOrTable && WIRE_CONTRACT_RE.test(joined));

  return { isSpecQuery, specIds, canonicalCandidates };
}

function rankResultPrimaryUrls(results: SearchResult[], existingUrls: Set<string>): PrimarySourceCandidate[] {
  const scored: Array<{ candidate: PrimarySourceCandidate; score: number; index: number }> = [];
  const seen = new Set(existingUrls);

  results.forEach((item, index) => {
    const rawUrl = item.url?.trim();
    if (!rawUrl) return;
    const canon = canonicalizeSpecUrl(rawUrl);
    if (seen.has(canon.url)) return;
    let host = "";
    let path = "";
    try {
      const u = new URL(canon.url);
      host = u.hostname.toLowerCase();
      path = u.pathname.toLowerCase();
    } catch {
      return;
    }

    let score = 0;
    let label = host;
    for (const rule of PRIMARY_HOST_PRIORITY) {
      if (rule.match(host, path)) {
        score = rule.score;
        label = canon.rfcNumber ? `RFC ${canon.rfcNumber} (IETF verbatim text)` : rule.label;
        break;
      }
    }
    if (score === 0 && index === 0) {
      // Fallback to top search lead when needed for repeated-topic escalation.
      score = 10;
      label = host;
    }
    if (score > 0) {
      seen.add(canon.url);
      scored.push({
        candidate: {
          url: canon.url,
          label,
          source: canon.canonicalized ? "canonical" : "result",
        },
        score,
        index,
      });
    }
  });

  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.map((entry) => entry.candidate);
}

function extractFocusTerms(queries: string[], specIds: string[]): string {
  const raw = queries[0] ?? "";
  let stripped = raw
    .replace(/\b-?site:\S+/gi, " ")
    .replace(/\bRFC[\s-]?\d{1,5}\b/gi, " ")
    .replace(/\b(draft-[a-z0-9]+-[a-z0-9-]+(?:-\d{2})?)\b/gi, " ")
    .replace(/\b(?:ietf|specification|spec|official|docs?)\b/gi, " ")
    .replace(/§\s*(\d+(?:\.\d+)*)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (stripped.length < 3) {
    stripped = raw.replace(/\b-?site:\S+/gi, " ").replace(/\s+/g, " ").trim() || specIds[0] || "specification";
  }
  return stripped.slice(0, 90);
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): { similarity: number; shared: number } {
  if (a.size === 0 || b.size === 0) return { similarity: 0, shared: 0 };
  let shared = 0;
  for (const tok of a) {
    if (b.has(tok)) shared++;
  }
  if (shared === 0) return { similarity: 0, shared: 0 };
  const union = a.size + b.size - shared;
  return { similarity: union > 0 ? shared / union : 0, shared };
}

function countRepeatedTopic(
  history: TopicHistory | undefined,
  tokens: Set<string>,
  specIds: Set<string>,
): { priorCount: number; priorTopUrl?: string } {
  if (!history || history.records.length === 0) return { priorCount: 0 };
  // Avoid spurious repeat hits on trivial 1-token throwaway queries (e.g., "q" or "test") unless it's a spec ID.
  const distinctiveEnough = specIds.size > 0 || tokens.size >= 2 || [...tokens].some((t) => t.length >= 6);
  if (!distinctiveEnough) return { priorCount: 0 };

  let priorCount = 0;
  let priorTopUrl: string | undefined;
  for (const prev of history.records) {
    let sameSpec = false;
    for (const id of specIds) {
      if (prev.specIds.has(id)) { sameSpec = true; break; }
    }
    const { similarity, shared } = jaccardSimilarity(tokens, prev.tokens);
    const sameTopic = sameSpec
      || (shared >= 2 && similarity >= 0.45)
      || (tokens.size === 1 && prev.tokens.size === 1 && shared === 1 && [...tokens][0]!.length >= 6);
    if (sameTopic) {
      priorCount++;
      if (prev.topUrl) priorTopUrl = prev.topUrl;
    }
  }
  return { priorCount, priorTopUrl };
}

/** Detect exact-spec / normative queries or repeated same-topic searches and build a 1-line
 *  ready-to-call `web_fetch` primary-source bridge. Pure & zero-network. */
export function evaluatePrimarySourceEscalation(opts: {
  queries: string[];
  results: SearchResult[];
  history?: TopicHistory;
}): PrimarySourceEscalation | undefined {
  const queries = opts.queries.map((q) => q.trim()).filter(Boolean);
  if (queries.length === 0) return undefined;

  const { isSpecQuery, specIds, canonicalCandidates } = extractSpecReferences(queries);
  const tokens = tokenizeTopic(queries.join(" "));
  const specIdSet = new Set(specIds.map((id) => id.toUpperCase()));
  const { priorCount, priorTopUrl } = countRepeatedTopic(opts.history, tokens, specIdSet);
  const isRepeated = priorCount >= 1;

  // Build ranked primary URL candidates: canonical spec URLs first, then authoritative result URLs.
  const seenUrls = new Set(canonicalCandidates.map((c) => c.url));
  const resultCandidates = rankResultPrimaryUrls(opts.results, seenUrls);
  const authoritativeResults = resultCandidates.filter((c) => c.source === "canonical" || c.label !== new URL(c.url).hostname.toLowerCase());
  const primaryUrls: PrimarySourceCandidate[] = [
    ...canonicalCandidates,
    ...(authoritativeResults.length > 0 ? authoritativeResults : resultCandidates),
  ].slice(0, 3);

  if (primaryUrls.length === 0 && priorTopUrl) {
    primaryUrls.push({ url: priorTopUrl, label: "prior lead", source: "result" });
  }

  // Record this query in session history after evaluating against prior records.
  if (opts.history) {
    opts.history.records.push({
      query: queries[0]!,
      tokens,
      specIds: specIdSet,
      topUrl: primaryUrls[0]?.url ?? opts.results[0]?.url,
    });
    if (opts.history.records.length > MAX_TOPIC_HISTORY) {
      opts.history.records.splice(0, opts.history.records.length - MAX_TOPIC_HISTORY);
    }
  }

  if (!isSpecQuery && !isRepeated) return undefined;
  // For repeated non-spec searches with 0 URLs available at all, only warn if there is a URL or a spec ID.
  const bestPrimary = primaryUrls[0];
  if (!bestPrimary && !isSpecQuery) return undefined;

  const focusTerms = extractFocusTerms(queries, specIds);
  const reason: PrimarySourceEscalation["reason"] =
    isSpecQuery && isRepeated ? "spec_and_repeated" : isSpecQuery ? "spec_lookup" : "repeated_topic";

  const specSummary = specIds.length > 0 ? specIds.join(", ") : "normative spec/contract";
  const repeatCount = isRepeated ? priorCount + 1 : undefined;

  const headline = reason === "spec_and_repeated"
    ? `PRIMARY SOURCE ESCALATION (exact spec ${specSummary} · repeated search #${repeatCount}): Search snippets cannot establish exact spec tables, error codes, or flags — stop re-searching and fetch the verbatim primary source.`
    : reason === "spec_lookup"
      ? `PRIMARY SOURCE ESCALATION (exact spec lookup: ${specSummary}): Search snippets cannot establish exact spec tables, error codes, or flags — fetch the verbatim primary source directly.`
      : `PRIMARY SOURCE ESCALATION (repeated search #${repeatCount} on this topic): Stop cross-examining search snippets — fetch the primary source directly.`;

  const fetchTargetUrl = bestPrimary?.url ?? "";
  const fetchBridge = fetchTargetUrl
    ? `Fetch verbatim (${bestPrimary!.label}) -> web_fetch({ urls: ${JSON.stringify(fetchTargetUrl)}, query_terms: ${JSON.stringify(focusTerms)} })`
    : `Fetch the authoritative specification URL directly with web_fetch({ urls: "<primaryUrl>", query_terms: ${JSON.stringify(focusTerms)} }) instead of iterating on search snippets.`;

  const extraCanonical = canonicalCandidates
    .slice(1)
    .map((c) => `${c.label}: ${c.url}`);

  const comments = [
    headline,
    fetchBridge,
    ...(extraCanonical.length > 0 ? [`Additional canonical specs: ${extraCanonical.join(" | ")}`] : []),
  ];

  return {
    reason,
    specIds,
    primaryUrls,
    ...(repeatCount !== undefined ? { repeatCount } : {}),
    fetchSuggestion: {
      urls: fetchTargetUrl,
      query_terms: focusTerms,
    },
    comments,
  };
}
