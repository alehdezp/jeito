// Deterministic local token-overlap + BM25 fallback for s1.* when OpenRouter/classifier
// returns 402 / Insufficient credits / missing classifier / transient provider failure.

const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "been", "being", "by", "can",
  "could", "did", "do", "does", "for", "from", "had", "has", "have", "he",
  "her", "here", "him", "his", "how", "i", "if", "in", "into", "is", "it",
  "its", "just", "may", "me", "might", "more", "most", "my", "no", "nor",
  "not", "of", "on", "one", "only", "or", "other", "our", "out", "over",
  "own", "same", "she", "should", "so", "some", "such", "than", "that",
  "the", "their", "them", "then", "there", "these", "they", "this", "those",
  "through", "to", "too", "under", "up", "us", "very", "was", "we", "were",
  "what", "when", "where", "which", "while", "who", "whom", "why", "will",
  "with", "would", "yes", "you", "your",
]);

const RECOVERABLE_S1_ERR_RE = new RegExp(
  [
    "\\b402\\b",
    "insufficient\\s+credits?",
    "payment\\s+required",
    "requires\\s+a\\s+configured\\s+classifier",
    "classifier\\s+model\\s+not\\s+found",
    "unknown\\s+classifier\\s+model",
    "modelRegistry\\s+unavailable",
    "models\\.classify\\s+is\\s+unavailable",
    "s1\\s+classify\\s+failed",
    "quota",
    "rate[\\s_-]?limit",
    "\\b429\\b",
    "\\b50[0234]\\b",
    "timed?\\s*out",
    "timeout",
    "fetch\\s+failed",
    "ECONNREFUSED",
    "ENOTFOUND",
    "ETIMEDOUT",
    "unauthorized",
    "\\b401\\b",
    "api\\s+key",
    "no\\s+auth",
  ].join("|"),
  "i",
);

export function isRecoverableS1Error(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? "");
  return RECOVERABLE_S1_ERR_RE.test(msg);
}

function stringifyState(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function stemToken(token: string): string {
  if (token.length <= 3) return token;
  if (token.endsWith("ies") && token.length > 4) return `${token.slice(0, -3)}y`;
  if (token.endsWith("ing") && token.length > 5) return token.slice(0, -3);
  if (token.endsWith("ed") && token.length > 4) return token.slice(0, -2);
  if (token.endsWith("es") && token.length > 4) return token.slice(0, -2);
  if (token.endsWith("s") && !token.endsWith("ss") && token.length > 3) return token.slice(0, -1);
  return token;
}

export function tokenizeForS1(text: string): string[] {
  const normalized = String(text ?? "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase();
  const raw = normalized.match(/[a-z0-9][a-z0-9_.-]*/g) ?? [];
  const out: string[] = [];
  for (const part of raw) {
    const subs = part.split(/[._-]+/).filter(Boolean);
    if (subs.length > 1) {
      for (const s of subs) {
        if (s.length >= 2 && !STOPWORDS.has(s)) out.push(stemToken(s));
      }
    }
    if (part.length >= 2 && !STOPWORDS.has(part)) {
      out.push(stemToken(part));
    }
  }
  return out;
}

function overlapScore(docText: string, queryText: string): number {
  const docTokens = tokenizeForS1(docText);
  const queryTokens = tokenizeForS1(queryText);
  if (docTokens.length === 0 || queryTokens.length === 0) return 0;

  const docCounts = new Map<string, number>();
  for (const tok of docTokens) docCounts.set(tok, (docCounts.get(tok) ?? 0) + 1);
  const uniqueQuery = [...new Set(queryTokens)];

  let matchedWeight = 0;
  for (const q of uniqueQuery) {
    if (docCounts.has(q)) {
      matchedWeight += 1;
    } else if (q.length >= 4) {
      // Partial stem/prefix credit for close lexical matches
      for (const d of docCounts.keys()) {
        if (d.length >= 4 && (d.startsWith(q) || q.startsWith(d))) {
          matchedWeight += 0.65;
          break;
        }
      }
    }
  }

  const coverage = matchedWeight / uniqueQuery.length;
  const lowerDoc = docText.toLowerCase();
  const lowerQuery = queryText.toLowerCase().trim();
  const exactBoost = lowerQuery.length >= 4 && lowerDoc.includes(lowerQuery) ? 0.25 : 0;
  // Smooth mapping into [0, 1] so strong overlap crosses 0.5 while unrelated text stays low
  const raw = Math.min(1, coverage * 0.85 + exactBoost + (matchedWeight > 0 ? 0.12 : 0));
  return Number(Math.max(0, Math.min(1, raw)).toFixed(4));
}

function bm25ScoreItems(items: string[], queryText: string): number[] {
  const n = items.length;
  if (n === 0) return [];
  const queryTokens = [...new Set(tokenizeForS1(queryText))];
  if (queryTokens.length === 0) return items.map(() => 0);

  const docs = items.map((it) => tokenizeForS1(it));
  const avgdl = Math.max(1, docs.reduce((s, d) => s + d.length, 0) / n);
  const df = new Map<string, number>();
  for (const d of docs) {
    const uniq = new Set(d);
    for (const tok of uniq) df.set(tok, (df.get(tok) ?? 0) + 1);
  }

  const k1 = 1.2;
  const b = 0.75;
  const rawScores = docs.map((d, idx) => {
    const tf = new Map<string, number>();
    for (const tok of d) tf.set(tok, (tf.get(tok) ?? 0) + 1);
    const dl = d.length || 1;
    let bm25 = 0;
    let hits = 0;
    for (const q of queryTokens) {
      let freq = tf.get(q) ?? 0;
      if (freq === 0 && q.length >= 4) {
        for (const [dt, c] of tf) {
          if (dt.length >= 4 && (dt.startsWith(q) || q.startsWith(dt))) {
            freq = c * 0.6;
            break;
          }
        }
      }
      if (freq > 0) {
        hits++;
        const docFreq = df.get(q) ?? 1;
        const idf = Math.log((n - docFreq + 0.5) / (docFreq + 0.5) + 1);
        bm25 += idf * ((freq * (k1 + 1)) / (freq + k1 * (1 - b + b * (dl / avgdl))));
      }
    }
    const lowerItem = items[idx]!.toLowerCase();
    const lowerQuery = queryText.toLowerCase().trim();
    const phraseBoost = lowerQuery.length >= 4 && lowerItem.includes(lowerQuery) ? 1.5 : 0;
    const coverage = hits / queryTokens.length;
    return { bm25: bm25 + phraseBoost, coverage, hits };
  });

  const maxBm25 = Math.max(0.0001, ...rawScores.map((r) => r.bm25));
  return rawScores.map((r) => {
    if (r.hits === 0 && r.bm25 === 0) return 0;
    const normBm25 = r.bm25 / maxBm25;
    // Combine corpus-relative BM25 with absolute lexical coverage so relevant matches score > 0.5
    const score = 0.55 * normBm25 + 0.45 * Math.min(1, r.coverage * 1.15);
    return Number(Math.max(0, Math.min(1, score)).toFixed(4));
  });
}

export function localS1Bool(
  state: unknown,
  instructions: string,
  opts?: { criteria?: Record<string, string> | [string, string] },
): { answer: boolean; probability: number; _fallback: "local" } {
  const text = stringifyState(state);
  let posText = String(instructions ?? "");
  let negText = "";
  if (Array.isArray(opts?.criteria)) {
    negText = String(opts.criteria[0] ?? "");
    posText = `${posText} ${String(opts.criteria[1] ?? "")}`;
  } else if (opts?.criteria && typeof opts.criteria === "object") {
    if (typeof opts.criteria.true === "string") posText = `${posText} ${opts.criteria.true}`;
    if (typeof opts.criteria.false === "string") negText = opts.criteria.false;
  }
  const posScore = overlapScore(text, posText);
  const negScore = negText ? overlapScore(text, negText) * 0.35 : 0;
  const prob = Number(Math.max(0, Math.min(1, posScore - negScore)).toFixed(4));
  return { answer: prob >= 0.5, probability: prob, _fallback: "local" };
}

export function localS1Choice(
  state: unknown,
  instructions: string,
  criteria: Record<string, string> | string[],
): { choice: string; scores: Record<string, number>; _fallback: "local" } {
  const text = `${stringifyState(state)} ${String(instructions ?? "")}`;
  const entries: Array<[string, string]> = Array.isArray(criteria)
    ? criteria.map((c) => [String(c), String(c)])
    : Object.entries(criteria ?? {}).map(([k, v]) => [k, `${k} ${String(v ?? "")}`]);
  if (entries.length === 0) {
    return { choice: "", scores: {}, _fallback: "local" };
  }
  const raw = entries.map(([k, desc]) => [k, Math.max(0.01, overlapScore(text, desc))] as const);
  const sum = raw.reduce((acc, [, v]) => acc + v, 0) || 1;
  const scores: Record<string, number> = {};
  let bestKey = entries[0]![0];
  let bestVal = -1;
  for (const [k, v] of raw) {
    const p = Number((v / sum).toFixed(4));
    scores[k] = p;
    if (p > bestVal) {
      bestVal = p;
      bestKey = k;
    }
  }
  return { choice: bestKey, scores, _fallback: "local" };
}

export function localS1Score(
  state: unknown,
  instructions: string,
  criteria?: string[] | Record<string, string>,
): { score: number; _fallback: "local" } {
  const text = stringifyState(state);
  const query = [
    String(instructions ?? ""),
    Array.isArray(criteria) ? criteria.join(" ") : criteria && typeof criteria === "object" ? Object.values(criteria).join(" ") : "",
  ].join(" ");
  return { score: overlapScore(text, query), _fallback: "local" };
}

export function localS1Filter<T>(
  items: T[],
  instructions: string,
  opts?: { threshold?: number; criteria?: Record<string, string> | [string, string] },
): T[] & { _fallback: "local" } {
  const list = Array.from(items ?? []);
  const th = typeof opts?.threshold === "number" ? opts.threshold : 0.5;
  if (list.length === 0) {
    const empty: any = [];
    Object.defineProperty(empty, "_fallback", { value: "local", enumerable: false, configurable: true });
    return empty;
  }
  const texts = list.map((it) => stringifyState(it));
  const scores = bm25ScoreItems(texts, String(instructions ?? ""));
  const kept = list
    .map((item, index) => ({ item, score: scores[index] ?? 0, index }))
    .filter((row) => row.score >= th)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((row) => row.item);
  Object.defineProperty(kept, "_fallback", { value: "local", enumerable: false, configurable: true });
  return kept as T[] & { _fallback: "local" };
}

export function localS1Rank<T>(
  items: T[],
  rubric: string,
  opts?: { topK?: number; criteria?: string[] | Record<string, string> },
): Array<{ item: T; score: number; index: number; _fallback: "local" }> & { _fallback: "local" } {
  const list = Array.from(items ?? []);
  if (list.length === 0) {
    const empty: any = [];
    Object.defineProperty(empty, "_fallback", { value: "local", enumerable: false, configurable: true });
    return empty;
  }
  let criteriaPos = "";
  let criteriaNeg = "";
  if (Array.isArray(opts?.criteria)) {
    criteriaPos = opts.criteria.map(String).join(" ");
  } else if (opts?.criteria && typeof opts.criteria === "object") {
    const rec = opts.criteria as Record<string, string>;
    if (typeof rec.true === "string" || typeof rec.false === "string") {
      if (typeof rec.true === "string") criteriaPos = rec.true;
      if (typeof rec.false === "string") criteriaNeg = rec.false;
    } else {
      criteriaPos = Object.entries(rec).map(([k, v]) => `${k} ${String(v ?? "")}`).join(" ");
    }
  }
  const query = [String(rubric ?? ""), criteriaPos].filter(Boolean).join(" ");
  const texts = list.map((it) => stringifyState(it));
  const posScores = bm25ScoreItems(texts, query);
  const negScores = criteriaNeg ? texts.map((t) => overlapScore(t, criteriaNeg) * 0.25) : null;
  const scored = list
    .map((item, index) => {
      const base = posScores[index] ?? 0;
      const adjusted = negScores ? Number(Math.max(0, Math.min(1, base - (negScores[index] ?? 0))).toFixed(4)) : base;
      return { item, score: adjusted, index, _fallback: "local" as const };
    })
    .sort((a, b) => b.score - a.score || a.index - b.index);
  const sliced = opts?.topK && opts.topK > 0 ? scored.slice(0, Math.floor(opts.topK)) : scored;
  Object.defineProperty(sliced, "_fallback", { value: "local", enumerable: false, configurable: true });
  return sliced as Array<{ item: T; score: number; index: number; _fallback: "local" }> & { _fallback: "local" };
}

export function handleS1LocalFallbackOp(args: Record<string, any>): any {
  const op = String(args?.op ?? "").trim().toLowerCase();
  if (op === "bool") return localS1Bool(args?.state, String(args?.instructions ?? ""), args?.opts);
  if (op === "choice") return localS1Choice(args?.state, String(args?.instructions ?? ""), args?.criteria ?? {});
  if (op === "score") return localS1Score(args?.state, String(args?.instructions ?? ""), args?.criteria);
  if (op === "filter") {
    const items = localS1Filter(Array.isArray(args?.items) ? args.items : [], String(args?.instructions ?? ""), args?.opts);
    return { ok: true, items, _fallback: "local" };
  }
  if (op === "rank") {
    const items = localS1Rank(Array.isArray(args?.items) ? args.items : [], String(args?.rubric ?? ""), args?.opts);
    return { ok: true, items, _fallback: "local" };
  }
  return { ok: false, error: `Unsupported s1.localFallback op '${op}'` };
}
