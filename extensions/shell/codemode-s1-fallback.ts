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

function normalizeBoolCriteria(
  criteria: unknown,
  fallback: { true: string; false: string },
): Record<string, string> {
  if (Array.isArray(criteria)) {
    return { false: String(criteria[0] ?? ""), true: String(criteria[1] ?? "") };
  }
  if (criteria && typeof criteria === "object") {
    return criteria as Record<string, string>;
  }
  return fallback;
}

function wrapStateForClassifier(state: unknown): Record<string, unknown> {
  if (typeof state === "string") return { text: state };
  if (state && typeof state === "object" && !Array.isArray(state)) return state as Record<string, unknown>;
  return { value: state };
}

async function resolveHostClassifierModel(models: any, opts?: Record<string, unknown>): Promise<any> {
  if (!models || typeof models.classify !== "function") {
    throw new Error("s1.* requires a configured classifier model (models.classify is unavailable)");
  }
  const hasExplicit = Boolean(opts?.provider || opts?.model);
  if (hasExplicit && typeof models.getModelOfType === "function") {
    const found = await models.getModelOfType(
      "classifier",
      String(opts?.provider ?? "openrouter"),
      String(opts?.model ?? "liquid/d1.2"),
    );
    if (found) return found;
  }
  if (!hasExplicit && typeof models.getAvailableOfType === "function") {
    const avail = await models.getAvailableOfType("classifier");
    const list = Array.isArray(avail) ? avail : [];
    if (list.length === 0) {
      throw new Error("s1.* requires a configured classifier model (classifier model not found)");
    }
    const pref = list.find((x: any) => x && x.provider === "openrouter" && (x.id === "liquid/d1.2" || x.model === "liquid/d1.2"));
    if (pref) {
      if (typeof models.getModelOfType === "function") {
        try {
          const exact = await models.getModelOfType("classifier", "openrouter", "liquid/d1.2");
          if (exact) return exact;
        } catch {}
      }
      return pref;
    }
    return list[0];
  }
  if (typeof models.getModelOfType === "function") {
    const def = await models.getModelOfType("classifier", "openrouter", "liquid/d1.2");
    if (def) return def;
  }
  throw new Error("s1.* requires a configured classifier model (classifier model not found)");
}

/**
 * Execute s1.{bool,choice,score,filter,rank} on the host for V8 REPL (and host-side callers),
 * using ctx.modelRegistry.classify when configured and falling back deterministically to local BM25/overlap.
 */
export async function executeHostS1Op(
  opName: string,
  rawArgs: unknown[],
  execCtx?: any,
  signal?: AbortSignal,
): Promise<unknown> {
  const op = String(opName || "").trim().toLowerCase();
  const models = execCtx?.modelRegistry ?? execCtx?.models;

  if (op === "bool") {
    const state = rawArgs[0];
    const instructions = String(rawArgs[1] ?? "");
    const o = rawArgs[2] && typeof rawArgs[2] === "object" ? (rawArgs[2] as Record<string, any>) : undefined;
    if (o?.fallback === "local") return localS1Bool(state, instructions, o);
    try {
      const m = await resolveHostClassifierModel(models, o);
      const isStr = typeof state === "string";
      const inst = isStr ? `Strictly evaluate \`text\`: ${instructions}` : instructions;
      const def = isStr
        ? { true: "Yes: `text` directly and specifically satisfies the requirement", false: "No: `text` does NOT satisfy the requirement or is unrelated" }
        : { true: "Yes, satisfies the condition", false: "No, does not satisfy the condition" };
      const res = await models.classify(
        m,
        { state: wrapStateForClassifier(state), questions: { q: { type: "bool", instructions: inst, criteria: normalizeBoolCriteria(o?.criteria, def) } } },
        { timeoutMs: o?.timeoutMs ?? 10_000, maxRetries: 0, ...(signal ? { signal } : {}) },
      );
      if (res?.stopReason !== "stop") throw new Error(res?.errorMessage || `s1 classify failed: ${String(res?.stopReason)}`);
      const a = res.answers?.q;
      const p = Number(a?.probability ?? a?.noul ?? 0);
      return { answer: typeof a?.answer === "boolean" ? a.answer : p >= 0.5, probability: p };
    } catch (err) {
      if (o?.strict === true || o?.fallback === false || !isRecoverableS1Error(err)) throw err;
      return localS1Bool(state, instructions, o);
    }
  }

  if (op === "choice") {
    const state = rawArgs[0];
    const instructions = String(rawArgs[1] ?? "");
    const criteria = (rawArgs[2] ?? {}) as Record<string, string> | string[];
    const o = rawArgs[3] && typeof rawArgs[3] === "object" ? (rawArgs[3] as Record<string, any>) : undefined;
    if (o?.fallback === "local") return localS1Choice(state, instructions, criteria);
    try {
      const m = await resolveHostClassifierModel(models, o);
      const res = await models.classify(
        m,
        { state: wrapStateForClassifier(state), questions: { q: { type: "choice", instructions, criteria } } },
        { timeoutMs: o?.timeoutMs ?? 10_000, maxRetries: 0, ...(signal ? { signal } : {}) },
      );
      if (res?.stopReason !== "stop") throw new Error(res?.errorMessage || `s1 classify failed: ${String(res?.stopReason)}`);
      const a = res.answers?.q;
      return { choice: a?.choice, scores: a?.scores ?? a?.probabilities ?? {} };
    } catch (err) {
      if (o?.strict === true || o?.fallback === false || !isRecoverableS1Error(err)) throw err;
      return localS1Choice(state, instructions, criteria);
    }
  }

  if (op === "score") {
    const state = rawArgs[0];
    const instructions = String(rawArgs[1] ?? "");
    const criteria = rawArgs[2] as string[] | Record<string, string> | undefined;
    const o = rawArgs[3] && typeof rawArgs[3] === "object" ? (rawArgs[3] as Record<string, any>) : undefined;
    if (o?.fallback === "local") return localS1Score(state, instructions, criteria);
    try {
      const m = await resolveHostClassifierModel(models, o);
      const res = await models.classify(
        m,
        { state: wrapStateForClassifier(state), questions: { q: { type: "score", instructions, criteria } } },
        { timeoutMs: o?.timeoutMs ?? 10_000, maxRetries: 0, ...(signal ? { signal } : {}) },
      );
      if (res?.stopReason !== "stop") throw new Error(res?.errorMessage || `s1 classify failed: ${String(res?.stopReason)}`);
      const a = res.answers?.q;
      return { score: Number(a?.score ?? 0) };
    } catch (err) {
      if (o?.strict === true || o?.fallback === false || !isRecoverableS1Error(err)) throw err;
      return localS1Score(state, instructions, criteria);
    }
  }

  if (op === "filter") {
    const list = Array.from((rawArgs[0] as Iterable<unknown>) ?? []);
    const instructions = String(rawArgs[1] ?? "");
    const o = rawArgs[2] && typeof rawArgs[2] === "object" ? (rawArgs[2] as Record<string, any>) : undefined;
    if (list.length === 0) return [];
    if (o?.fallback === "local") return localS1Filter(list, instructions, o);
    try {
      const th = typeof o?.threshold === "number" ? o.threshold : 0.5;
      const bs = Math.max(1, Math.min(24, Math.floor(Number(o?.batchSize ?? 24) || 24)));
      const m = await resolveHostClassifierModel(models, o);
      const scored: Array<{ item: unknown; probability: number }> = [];
      for (let off = 0; off < list.length; off += bs) {
        const chunk = list.slice(off, off + bs);
        const state = Object.fromEntries(chunk.map((it, idx) => [`item_${idx}`, typeof it === "string" ? it : JSON.stringify(it)]));
        const questions = Object.fromEntries(chunk.map((_, idx) => [
          `q_${idx}`,
          {
            type: "bool",
            instructions: `Evaluate \`item_${idx}\`: ${instructions}`,
            criteria: normalizeBoolCriteria(o?.criteria, {
              true: `\`item_${idx}\` clearly matches`,
              false: `\`item_${idx}\` does NOT match or is unrelated`,
            }),
          },
        ]));
        const res = await models.classify(m, { state, questions }, { timeoutMs: o?.timeoutMs ?? 15_000, maxRetries: 0, ...(signal ? { signal } : {}) });
        if (res?.stopReason !== "stop") throw new Error(res?.errorMessage || `s1 classify failed: ${String(res?.stopReason)}`);
        for (let idx = 0; idx < chunk.length; idx++) {
          const a = res.answers?.[`q_${idx}`];
          const p = Number(a?.probability ?? a?.noul ?? 0);
          scored.push({ item: chunk[idx], probability: p });
        }
      }
      return scored.filter((x) => x.probability >= th).sort((a, b) => b.probability - a.probability).map((x) => x.item);
    } catch (err) {
      if (o?.strict === true || o?.fallback === false || !isRecoverableS1Error(err)) throw err;
      return localS1Filter(list, instructions, o);
    }
  }

  if (op === "rank") {
    const list = Array.from((rawArgs[0] as Iterable<unknown>) ?? []);
    const rubric = String(rawArgs[1] ?? "");
    const oArg = rawArgs[2];
    const o = typeof oArg === "number" ? { topK: oArg } : (oArg && typeof oArg === "object" ? (oArg as Record<string, any>) : undefined);
    if (list.length === 0) return [];
    if (o?.fallback === "local") return localS1Rank(list, rubric, o);
    try {
      const bs = Math.max(1, Math.min(24, Math.floor(Number(o?.batchSize ?? 24) || 24)));
      const useScale = Array.isArray(o?.criteria) && o.criteria.length >= 2;
      const m = await resolveHostClassifierModel(models, o);
      const scored: Array<{ item: unknown; score: number; index: number }> = [];
      for (let off = 0; off < list.length; off += bs) {
        const chunk = list.slice(off, off + bs);
        const state = Object.fromEntries(chunk.map((it, idx) => [`item_${idx}`, typeof it === "string" ? it : JSON.stringify(it)]));
        const questions = Object.fromEntries(chunk.map((_, idx) => [
          `q_${idx}`,
          useScale
            ? { type: "score", instructions: `Evaluate \`item_${idx}\`: ${rubric}`, criteria: (o!.criteria as unknown[]).map(String) }
            : {
                type: "bool",
                instructions: `Evaluate \`item_${idx}\`: ${rubric}`,
                criteria: normalizeBoolCriteria(o?.criteria, {
                  true: `\`item_${idx}\` strongly and specifically matches: ${rubric}`,
                  false: `\`item_${idx}\` does NOT match or is unrelated`,
                }),
              },
        ]));
        const res = await models.classify(m, { state, questions }, { timeoutMs: o?.timeoutMs ?? 15_000, maxRetries: 0, ...(signal ? { signal } : {}) });
        if (res?.stopReason !== "stop") throw new Error(res?.errorMessage || `s1 classify failed: ${String(res?.stopReason)}`);
        for (let idx = 0; idx < chunk.length; idx++) {
          const a = res.answers?.[`q_${idx}`];
          const sc = useScale ? Number(a?.score ?? a?.probability ?? a?.noul ?? 0) : Number(a?.probability ?? a?.noul ?? a?.score ?? 0);
          scored.push({ item: chunk[idx], score: sc, index: off + idx });
        }
      }
      scored.sort((a, b) => b.score - a.score || a.index - b.index);
      return o?.topK && o.topK > 0 ? scored.slice(0, Math.floor(o.topK)) : scored;
    } catch (err) {
      if (o?.strict === true || o?.fallback === false || !isRecoverableS1Error(err)) throw err;
      return localS1Rank(list, rubric, o);
    }
  }

  throw new Error(`Unsupported s1 operation 's1.${opName}'`);
}
