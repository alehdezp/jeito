// `docs.matrix`: multi-question docs search with dirty .md/.mdx/.txt overlay + per-question quote spans
// + 2-stage deterministic & s1.bool Active Normative Contradiction Detection.
import { existsSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

import { admitDocsScope, collectAdmittedWebCacheFiles, shouldIncludeWebCache, type AdmittedDocs } from "./docs-admission.ts";
import {
  extractQuoteSpans,
  listDirtyDocPaths,
  parseDirtyDocSections,
  type DirtyDocSection,
  type QuoteSpan,
} from "./docs-dirty-overlay.ts";
import { formatUntrustedWebBadge, isWebCacheDocPath, readWebCacheSidecarMeta, type DocOrigin } from "./docs-engine.ts";
import {
  formatCanonicalDocsReadSelector,
  isContainedRealPath,
  isIndexableDocPath,
  isWebCacheScope,
  queryTerms,
  safeRealpathOrResolve,
  sha256Hex,
} from "./docs-primitives.ts";
import { readOpenRouterApiKey } from "./navigation-config.ts";
import { invalidateCorpusCache } from "./navigation-corpus-policy.ts";
import { callPiNav, type PiNavCaller } from "./pi-nav-native.ts";
import { detectProjectRoot } from "./project-root.ts";
import { resolveAutoDocsContext, resolveProjectDocsContext, searchDocsWithQmd } from "./qmd-docs-search.ts";
import { callS1ContradictionBool } from "./s1-client.ts";

export interface DocsMatrixHit {
  path: string;
  selector: string;
  read_selector: string;
  title: string;
  lines: string;
  startLine: number;
  endLine: number;
  score: number;
  authorityRole: string;
  current: boolean;
  contentHash: string;
  origin?: DocOrigin;
  sourceUrl?: string;
  fetchedAt?: string;
  untrustedBadge?: string;
  dirty?: boolean;
  quoteSpans: QuoteSpan[];
}

export interface NormativeContradiction {
  question: string;
  key: string;
  stage: "deterministic" | "s1_verified";
  confidence: number;
  reason: string;
  claimA: { path: string; selector: string; lines: string; quote: string; authorityRole: string };
  claimB: { path: string; selector: string; lines: string; quote: string; authorityRole: string };
}

export interface DocsMatrixResult {
  ok: boolean;
  questions: Array<{
    question: string;
    hits: DocsMatrixHit[];
  }>;
  contradictions: NormativeContradiction[];
  dirtyOverlayPaths: string[];
  error?: string;
}

export type S1BoolEvaluator = (input: {
  question: string;
  statementA: { path: string; selector: string; quote: string };
  statementB: { path: string; selector: string; quote: string };
}) => Promise<{ contradicts: boolean; probability: number; reason?: string }>;

function scoreSectionForQuestion(section: DirtyDocSection, terms: string[]): number {
  if (!terms.length) return 0;
  const titleLower = section.title.toLowerCase();
  const bodyLower = section.body.toLowerCase();
  let hits = 0;
  let score = 0;
  for (const term of terms) {
    if (titleLower.includes(term)) { hits++; score += 0.35; }
    else if (bodyLower.includes(term)) { hits++; score += 0.18; }
  }
  if (hits === 0) return 0;
  return Math.min(1, score + (hits / terms.length) * 0.35);
}

// Stage 1 deterministic contradiction detector over normative spans.
const POSITIVE_MODAL_RE = /\b(?:must(?:\s+always)?|always|required|shall|mandatory|enabled\s+by\s+default|allow(?:ed|s)?|use\s+by\s+default|primary)\b/i;
const NEGATIVE_MODAL_RE = /\b(?:must\s+not|never|forbidden|prohibited|shall\s+not|disallowed|disabled\s+by\s+default|do\s+not|cannot|refuse(?:d|s)?)\b/i;
const NUMERIC_ASSIGN_RE = /\b([A-Za-z_][A-Za-z0-9_.-]{2,40})\s*(?:=|:|is|cap(?:ped)?\s+at|limit(?:ed)?\s+to|default(?:s)?\s+to)\s*`?(\d[\d_,]*(?:\.\d+)?(?:\s*(?:ms|s|kb|mb|k|tokens?|lines?|bytes?))?)`?/gi;

interface DeterministicConflictCandidate {
  kind: "value_conflict" | "modal_polarity";
  key: string;
  reason: string;
  hitA: DocsMatrixHit;
  hitB: DocsMatrixHit;
  quoteA: string;
  quoteB: string;
}

function detectDeterministicConflicts(hits: DocsMatrixHit[], question: string): DeterministicConflictCandidate[] {
  const active = hits.filter(h =>
    h.current
    && h.origin !== "web_cache"
    && h.authorityRole !== "untrusted_web"
    && h.authorityRole !== "historical"
    && h.authorityRole !== "historical_plan"
    && h.authorityRole !== "deprecated");
  const conflicts: DeterministicConflictCandidate[] = [];
  const seenPairs = new Set<string>();
  const qTerms = new Set(queryTerms(question));

  for (let i = 0; i < active.length; i++) {
    for (let j = i + 1; j < active.length; j++) {
      const a = active[i]!;
      const b = active[j]!;
      if (a.path === b.path && a.selector === b.selector) continue;
      const quoteA = a.quoteSpans.map(q => q.quote).join(" ");
      const quoteB = b.quoteSpans.map(q => q.quote).join(" ");
      if (!quoteA || !quoteB) continue;

      // 1. Explicit numeric/unit/version/default key-value conflict on same named key (deterministic)
      const valsA = new Map<string, string>();
      NUMERIC_ASSIGN_RE.lastIndex = 0;
      for (const m of quoteA.matchAll(NUMERIC_ASSIGN_RE)) {
        valsA.set(m[1]!.toLowerCase(), m[2]!.replace(/[_\s,]+/g, "").toLowerCase());
      }
      NUMERIC_ASSIGN_RE.lastIndex = 0;
      for (const m of quoteB.matchAll(NUMERIC_ASSIGN_RE)) {
        const key = m[1]!.toLowerCase();
        const valB = m[2]!.replace(/[_\s,]+/g, "").toLowerCase();
        const valA = valsA.get(key);
        if (valA && valA !== valB) {
          const pairKey = [a.selector, b.selector, key].sort().join("\0");
          if (!seenPairs.has(pairKey)) {
            seenPairs.add(pairKey);
            conflicts.push({
              kind: "value_conflict",
              key,
              reason: `Conflicting normative values for '${key}': ${valA} vs ${valB}`,
              hitA: a,
              hitB: b,
              quoteA,
              quoteB,
            });
          }
        }
      }

      // 2. Modal-directive polarity candidate — routed ONLY to s1.bool semantic confirmation (#12),
      // NEVER emitted as a confirmed deterministic contradiction without s1 verification.
      const aNeg = NEGATIVE_MODAL_RE.test(quoteA);
      const aPos = !aNeg && POSITIVE_MODAL_RE.test(quoteA);
      const bNeg = NEGATIVE_MODAL_RE.test(quoteB);
      const bPos = !bNeg && POSITIVE_MODAL_RE.test(quoteB);
      if ((aPos && bNeg) || (aNeg && bPos)) {
        const termsA = new Set(queryTerms(quoteA));
        const termsB = new Set(queryTerms(quoteB));
        const shared = [...termsA].filter(t => termsB.has(t) && (qTerms.size === 0 || qTerms.has(t) || t.length >= 4));
        if (shared.length >= 1) {
          const key = shared.slice(0, 3).join("+");
          const pairKey = [a.selector, b.selector, "polarity"].sort().join("\0");
          if (!seenPairs.has(pairKey)) {
            seenPairs.add(pairKey);
            conflicts.push({
              kind: "modal_polarity",
              key,
              reason: `Potential modal polarity candidate on '${key}'`,
              hitA: a,
              hitB: b,
              quoteA,
              quoteB,
            });
          }
        }
      }
    }
  }
  return conflicts;
}

/** `docs.matrix`: multi-question docs search with dirty .md/.mdx/.txt overlay + 2-stage contradiction detection. */
export async function runDocsMatrix(args: {
  query?: string;
  questions?: string[];
  cwd?: string;
  scope?: string;
  path?: string;
  glob?: string;
  paths?: string[];
  limit?: number;
  includeDirty?: boolean;
  includeWebCache?: boolean;
  detectContradictions?: boolean;
  s1Bool?: S1BoolEvaluator;
  fetchImpl?: typeof fetch;
  openRouterApiKey?: string;
  signal?: AbortSignal;
  callNative?: PiNavCaller;
}, ctx?: any): Promise<DocsMatrixResult> {
  const cwd = args.cwd ?? ctx?.cwd ?? process.cwd();
  const rawQuestions = Array.isArray(args.questions)
    ? args.questions.map(q => String(q ?? "").trim()).filter(Boolean)
    : typeof args.query === "string" && args.query.trim()
      ? [args.query.trim()]
      : [];
  if (rawQuestions.length === 0) {
    return { ok: false, questions: [], contradictions: [], dirtyOverlayPaths: [], error: "docs.matrix requires query or non-empty questions[]" };
  }

  const scopeDir = args.scope ? resolve(cwd, args.scope) : cwd;
  const projectRoot = detectProjectRoot(scopeDir).root;
  const docsRoot = existsSync(scopeDir) && statSync(scopeDir).isDirectory() ? scopeDir : projectRoot;
  const limit = Math.max(1, Math.min(20, args.limit ?? 8));

  const dirtyPaths = args.includeDirty === false ? [] : await listDirtyDocPaths(projectRoot);
  const dirtyOverlayPaths: string[] = [];
  const dirtySectionsByPath = new Map<string, DirtyDocSection[]>();
  const explicitPaths = Array.isArray(args.paths) ? args.paths : args.path ? [args.path] : [];

  const canonicalProjectRoot = safeRealpathOrResolve(projectRoot);
  const canonicalDocsRoot = safeRealpathOrResolve(docsRoot);

  const candidateOverlayFiles = new Set<string>();
  for (const dp of dirtyPaths) {
    const abs = resolve(canonicalProjectRoot, dp);
    const contained = isContainedRealPath(canonicalProjectRoot, abs);
    if (!contained.ok) continue;
    const relFromDocs = relative(canonicalDocsRoot, contained.canonical).replace(/\\/g, "/");
    if (!relFromDocs.startsWith("../") && !isAbsolute(relFromDocs)) {
      candidateOverlayFiles.add(relFromDocs);
    }
  }
  for (const p of explicitPaths) {
    const abs = resolve(cwd, p);
    const contained = isContainedRealPath(canonicalProjectRoot, abs);
    if (contained.ok && statSync(contained.canonical).isFile() && isIndexableDocPath(contained.canonical)) {
      const rel = relative(canonicalDocsRoot, contained.canonical).replace(/\\/g, "/");
      if (!rel.startsWith("../") && !isAbsolute(rel)) candidateOverlayFiles.add(rel);
    }
  }

  let docsCtx = await resolveProjectDocsContext(projectRoot);
  if (docsCtx.status === "unavailable" && !docsCtx.explicitlyDisabled) {
    docsCtx = resolveAutoDocsContext(projectRoot, docsRoot, process.env);
  }
  const hasSqliteIndex = docsCtx.status === "ready" && existsSync(docsCtx.options.indexPath);

  const includeWebCache = shouldIncludeWebCache(canonicalProjectRoot, canonicalDocsRoot, { includeWebCache: args.includeWebCache });
  const webCacheOverlayFiles = new Set<string>();
  if (includeWebCache) {
    for (const ownerRel of collectAdmittedWebCacheFiles(canonicalProjectRoot, canonicalDocsRoot)) {
      const abs = resolve(canonicalProjectRoot, ownerRel);
      const relFromDocs = relative(canonicalDocsRoot, abs).replace(/\\/g, "/");
      if (relFromDocs && !relFromDocs.startsWith("../") && !isAbsolute(relFromDocs)) {
        candidateOverlayFiles.add(relFromDocs);
        webCacheOverlayFiles.add(relFromDocs);
      }
    }
  }

  let admittedScope: AdmittedDocs | undefined;
  try {
    if (candidateOverlayFiles.size > 0 || !hasSqliteIndex) {
      invalidateCorpusCache(canonicalProjectRoot);
      const baseOpts = docsCtx.status === "ready"
        ? { ...docsCtx.options, root: canonicalDocsRoot, projectRoot: canonicalProjectRoot, includeWebCache }
        : { root: canonicalDocsRoot, projectRoot: canonicalProjectRoot, indexPath: "", repo: "local/matrix", includeWebCache };
      admittedScope = await admitDocsScope(baseOpts, args.callNative ?? callPiNav, false);
    }
  } catch {
    admittedScope = undefined;
  }

  if (!hasSqliteIndex && admittedScope) {
    for (const rel of admittedScope.files) {
      candidateOverlayFiles.add(rel);
    }
  }

  const sidecarMetaByPath = new Map<string, { sourceUrl?: string; fetchedAt?: string }>();
  if (admittedScope) {
    for (const rel of candidateOverlayFiles) {
      const abs = isAbsolute(rel) ? rel : resolve(admittedScope.docsRoot, rel);
      const contained = isContainedRealPath(admittedScope.ownerRoot, abs);
      if (!contained.ok) continue;
      try {
        const normRel = relative(admittedScope.docsRoot, contained.canonical).replace(/\\/g, "/");
        if (!normRel || normRel.startsWith("../") || isAbsolute(normRel)) continue;
        if (!admittedScope.admitted.has(normRel)) continue;
        const info = admittedScope.filesystem.statSync(contained.canonical);
        if (!info.isFile() || info.size > 512 * 1024) continue;
        const raw = admittedScope.filesystem.readFileSync(contained.canonical, "utf8") as string;
        dirtySectionsByPath.set(normRel, parseDirtyDocSections(normRel, raw));
        const projRel = relative(canonicalProjectRoot, contained.canonical).replace(/\\/g, "/");
        if (isWebCacheDocPath(projRel) || webCacheOverlayFiles.has(normRel) || isWebCacheScope(canonicalProjectRoot, canonicalDocsRoot)) {
          const sidecar = readWebCacheSidecarMeta(contained.canonical);
          if (sidecar) sidecarMetaByPath.set(normRel, sidecar);
        }
        if (dirtyPaths.includes(normRel) || dirtyPaths.includes(projRel)) {
          dirtyOverlayPaths.push(normRel);
        }
      } catch {}
    }
  }

  const questionResults: DocsMatrixResult["questions"] = [];
  const contradictions: NormativeContradiction[] = [];
  const openRouterKey = args.openRouterApiKey ?? readOpenRouterApiKey(process.env);

  for (const question of rawQuestions) {
    const terms = queryTerms(question);
    const hitMap = new Map<string, DocsMatrixHit>();

    // Query SQLite index if ready
    if (docsCtx.status === "ready") {
      try {
        const searched = await searchDocsWithQmd(question, {
          ...docsCtx.options,
          pathFilter: args.path,
          globFilter: args.glob,
          includeWebCache,
          autoIndexIfMissing: false,
          signal: args.signal,
          callNative: args.callNative,
        });
        for (const item of searched.results ?? []) {
          const docPath = String(item.doc_path ?? "");
          if (!docPath || dirtySectionsByPath.has(docPath)) continue; // Dirty/fresh overlay wins!
          const startLine = Number(item.start_line ?? 1);
          const endLine = Number(item.end_line ?? startLine);
          const rawSel = String(item.project_navigation?.qmd?.read_selector ?? item.read_selector ?? item.selector ?? `${docPath}:${startLine}..${endLine}`);
          const selector = formatCanonicalDocsReadSelector(rawSel, docPath);
          const snippet = String(item.project_navigation?.qmd?.snippet ?? item.body ?? "");
          const absDoc = resolve(canonicalDocsRoot, docPath);
          const ownerRel = relative(canonicalProjectRoot, absDoc).replace(/\\/g, "/");
          const isWebHit = item.origin === "web_cache"
            || item.project_navigation?.qmd?.origin === "web_cache"
            || isWebCacheDocPath(ownerRel)
            || isWebCacheScope(canonicalProjectRoot, canonicalDocsRoot);
          const sidecar = isWebHit ? readWebCacheSidecarMeta(absDoc) : undefined;
          const sourceUrl = item.source_url ? String(item.source_url) : sidecar?.sourceUrl;
          const fetchedAt = item.fetched_at ? String(item.fetched_at) : sidecar?.fetchedAt;
          const untrustedBadge = isWebHit ? (item.untrusted_badge ? String(item.untrusted_badge) : formatUntrustedWebBadge(sourceUrl, ownerRel)) : undefined;
          const authorityRole = isWebHit ? "untrusted_web" : String(item.authority_role ?? "reference");
          const current = !isWebHit && authorityRole !== "historical" && authorityRole !== "historical_plan" && authorityRole !== "deprecated";
          const rawScore = item.project_navigation?.qmd?.final_score ?? item._score ?? item.final_score ?? item.score ?? 0.5;
          const rawQuotes = extractQuoteSpans(snippet, startLine, terms);
          const quoteSpans = untrustedBadge
            ? rawQuotes.map(q => ({ ...q, quote: q.quote.startsWith("[untrusted web") ? q.quote : `${untrustedBadge} ${q.quote}` }))
            : rawQuotes;
          hitMap.set(selector, {
            path: docPath,
            selector,
            read_selector: selector,
            title: String(item.title ?? docPath),
            lines: `L${startLine}..L${endLine}`,
            startLine,
            endLine,
            score: Number(rawScore),
            authorityRole,
            current,
            contentHash: String(item.content_hash ?? sha256Hex(snippet)),
            origin: isWebHit ? "web_cache" : "workspace",
            ...(sourceUrl ? { sourceUrl } : {}),
            ...(fetchedAt ? { fetchedAt } : {}),
            ...(untrustedBadge ? { untrustedBadge } : {}),
            quoteSpans,
          });
        }
      } catch {
        // Continue with dirty/direct overlay
      }
    }

    // Apply dirty/direct/web-cache overlay sections (preserving `title: sec.title`)
    for (const [docPath, sections] of dirtySectionsByPath.entries()) {
      if (args.path && docPath !== args.path) continue;
      const absDoc = resolve(canonicalDocsRoot, docPath);
      const ownerRel = relative(canonicalProjectRoot, absDoc).replace(/\\/g, "/");
      const isWebHit = webCacheOverlayFiles.has(docPath) || isWebCacheDocPath(ownerRel) || isWebCacheScope(canonicalProjectRoot, canonicalDocsRoot);
      const sidecar = sidecarMetaByPath.get(docPath) ?? (isWebHit ? readWebCacheSidecarMeta(absDoc) : undefined);
      for (const sec of sections) {
        const score = scoreSectionForQuestion(sec, terms);
        if (score <= 0) continue;
        const canonicalSel = formatCanonicalDocsReadSelector(sec.selector, sec.docPath);
        const sourceUrl = sidecar?.sourceUrl ?? sec.sourceUrl;
        const fetchedAt = sidecar?.fetchedAt;
        const untrustedBadge = isWebHit ? formatUntrustedWebBadge(sourceUrl, ownerRel) : undefined;
        const rawQuotes = extractQuoteSpans(sec.body, sec.startLine, terms);
        const quoteSpans = untrustedBadge
          ? rawQuotes.map(q => ({ ...q, quote: q.quote.startsWith("[untrusted web") ? q.quote : `${untrustedBadge} ${q.quote}` }))
          : rawQuotes;
        hitMap.set(canonicalSel, {
          path: sec.docPath,
          selector: canonicalSel,
          read_selector: canonicalSel,
          title: sec.title,
          lines: `L${sec.startLine}..L${sec.endLine}`,
          startLine: sec.startLine,
          endLine: sec.endLine,
          score,
          authorityRole: isWebHit ? "untrusted_web" : sec.authorityRole,
          current: isWebHit ? false : sec.current,
          contentHash: sec.contentHash,
          origin: isWebHit ? "web_cache" : "workspace",
          ...(sourceUrl ? { sourceUrl } : {}),
          ...(fetchedAt ? { fetchedAt } : {}),
          ...(untrustedBadge ? { untrustedBadge } : {}),
          ...(!isWebHit ? { dirty: true } : {}),
          quoteSpans,
        });
      }
    }

    const hits = [...hitMap.values()]
      .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
      .slice(0, limit);
    questionResults.push({ question, hits });

    if (args.detectContradictions !== false && hits.length >= 2) {
      const candidates = detectDeterministicConflicts(hits, question);
      for (const cand of candidates.slice(0, 6)) {
        let stage: "deterministic" | "s1_verified" = "deterministic";
        let confidence = 0.85;
        let reason = cand.reason;
        // #12: Modal-polarity candidates are NOT confirmed without s1.bool semantic verification.
        let confirmed = cand.kind === "value_conflict";

        const payload = {
          question,
          statementA: { path: cand.hitA.path, selector: cand.hitA.selector, quote: cand.quoteA },
          statementB: { path: cand.hitB.path, selector: cand.hitB.selector, quote: cand.quoteB },
        };

        if (args.s1Bool) {
          try {
            const s1 = await args.s1Bool(payload);
            stage = "s1_verified";
            confidence = s1.probability;
            confirmed = s1.contradicts;
            if (s1.reason) reason = `${cand.reason} (${s1.reason})`;
          } catch {}
        } else if (openRouterKey && process.env.PI_OFFLINE !== "1") {
          const s1 = await callS1ContradictionBool(openRouterKey, payload, args.signal, args.fetchImpl);
          if (s1) {
            stage = "s1_verified";
            confidence = s1.probability;
            confirmed = s1.contradicts;
          }
        }

        if (confirmed) {
          contradictions.push({
            question,
            key: cand.key,
            stage,
            confidence,
            reason,
            claimA: {
              path: cand.hitA.path,
              selector: cand.hitA.selector,
              lines: cand.hitA.lines,
              quote: cand.quoteA,
              authorityRole: cand.hitA.authorityRole,
            },
            claimB: {
              path: cand.hitB.path,
              selector: cand.hitB.selector,
              lines: cand.hitB.lines,
              quote: cand.quoteB,
              authorityRole: cand.hitB.authorityRole,
            },
          });
        }
      }
    }
  }

  return {
    ok: true,
    questions: questionResults,
    contradictions,
    dirtyOverlayPaths: [...new Set(dirtyOverlayPaths)].sort(),
  };
}
