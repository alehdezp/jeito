// Shared OpenRouter System One (`liquid/d1.2`) HTTP transport, parsers, and epistemic memo cache.
// Unifies the 3 previously duplicated S1 fetch clients across docs-engine and epistemic-verify.
import { clamp01, sha256Hex } from "./docs-primitives.ts";

export const DEFAULT_S1_ENDPOINT = "https://openrouter.ai/api/v1/systemone";
export const DEFAULT_S1_MODEL = "liquid/d1.2";
export const DEFAULT_S1_TIMEOUT_MS = 8_000;
export const S1_MAX_RERANK_CANDIDATES = 30;
export const S1_AUTHORITY_CHOICES = [
  "current_normative",
  "historical_plan",
  "deprecated",
  "example_only",
] as const;

export type S1AuthorityChoice = (typeof S1_AUTHORITY_CHOICES)[number];
export const S1_AUTHORITY_SET = new Set<string>(S1_AUTHORITY_CHOICES);

export function resolveS1Endpoint(explicit?: string, env: NodeJS.ProcessEnv = process.env): string {
  return explicit?.trim() || env.JEITO_S1_ENDPOINT?.trim() || DEFAULT_S1_ENDPOINT;
}

export function resolveS1Model(explicit?: string, env: NodeJS.ProcessEnv = process.env): string {
  return explicit?.trim() || env.JEITO_S1_MODEL?.trim() || DEFAULT_S1_MODEL;
}

export function parseS1Noul(answer: unknown): number | undefined {
  if (!answer || typeof answer !== "object") return undefined;
  const rec = answer as Record<string, unknown>;
  if (typeof rec.noul === "number" && Number.isFinite(rec.noul)) return clamp01(rec.noul);
  if (rec.type === "bool" && typeof rec.probability === "number" && Number.isFinite(rec.probability)) {
    return clamp01(rec.probability);
  }
  return undefined;
}

export function parseS1Authority(answer: unknown): S1AuthorityChoice {
  if (answer && typeof answer === "object") {
    const choice = (answer as Record<string, unknown>).choice;
    if (typeof choice === "string" && S1_AUTHORITY_SET.has(choice)) return choice as S1AuthorityChoice;
  }
  return "current_normative";
}

export async function callSystemOne(args: {
  apiKey: string;
  state: Record<string, unknown>;
  questions: Record<string, unknown>;
  model?: string;
  endpoint?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: true; answers: Record<string, unknown> } | { ok: false; error: string }> {
  if (!args.apiKey || !args.apiKey.trim()) {
    return { ok: false, error: "systemone_missing_api_key" };
  }
  const model = resolveS1Model(args.model);
  const endpoint = resolveS1Endpoint(args.endpoint);
  const timeoutMs = args.timeoutMs ?? DEFAULT_S1_TIMEOUT_MS;
  const fetchImpl = args.fetchImpl ?? globalThis.fetch;

  const controller = new AbortController();
  const onAbort = () => controller.abort(args.signal?.reason);
  if (args.signal) {
    if (args.signal.aborted) controller.abort(args.signal.reason);
    else args.signal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
  timer?.unref?.();

  try {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        authorization: `Bearer ${args.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model,
        state: args.state,
        questions: args.questions,
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      if (response.status === 402) {
        return { ok: false, error: "systemone_http_402_insufficient_credits" };
      }
      return { ok: false, error: `systemone_http_${response.status}` };
    }
    const payload = (await response.json()) as Record<string, unknown>;
    const answers = payload?.answers;
    if (!answers || typeof answers !== "object") {
      return { ok: false, error: "systemone_missing_answers" };
    }
    return { ok: true, answers: answers as Record<string, unknown> };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { ok: false, error: msg.slice(0, 120) };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (args.signal) args.signal.removeEventListener("abort", onAbort);
  }
}

// Module-level memo cache for S1 epistemic calls (keyed by endpoint + model + content hashes).
const epistemicS1Cache = new Map<string, any>();

export function clearEpistemicCaches(): void {
  epistemicS1Cache.clear();
}

export async function callS1ContradictionBool(
  apiKey: string,
  input: {
    question: string;
    statementA: { path: string; selector: string; quote: string };
    statementB: { path: string; selector: string; quote: string };
  },
  signal?: AbortSignal,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<{ contradicts: boolean; probability: number; reason?: string } | undefined> {
  const endpoint = resolveS1Endpoint();
  const model = resolveS1Model();
  const cacheKey = sha256Hex(`s1bool\0${endpoint}\0${model}\0${input.question}\0${input.statementA.quote}\0${input.statementB.quote}`);
  if (epistemicS1Cache.has(cacheKey)) return epistemicS1Cache.get(cacheKey);

  const res = await callSystemOne({
    apiKey,
    endpoint,
    model,
    timeoutMs: DEFAULT_S1_TIMEOUT_MS,
    signal,
    fetchImpl,
    state: {
      question: input.question,
      statementA: input.statementA,
      statementB: input.statementB,
    },
    questions: {
      contradicts: {
        type: "bool",
        instructions: "Do statementA and statementB actively contradict each other on an active normative requirement for question?",
        criteria: {
          true: "Both state incompatible active rules, defaults, limits, or prohibitions for the same subject",
          false: "Compatible, scoped to different contexts, or one is merely descriptive/historical",
        },
      },
    },
  });
  if (!res.ok) return undefined;
  const ans = res.answers.contradicts as Record<string, unknown> | undefined;
  const prob = typeof ans?.probability === "number"
    ? ans.probability
    : typeof ans?.noul === "number"
      ? ans.noul
      : undefined;
  if (prob === undefined) return undefined;
  const out = { contradicts: prob >= 0.65, probability: prob };
  epistemicS1Cache.set(cacheKey, out);
  return out;
}

export async function callS1ClaimGrounding(
  apiKey: string,
  claim: string,
  evidence: Array<{ sourceKind: "code" | "docs" | "web_cache"; path: string; excerpt: string; source_url?: string }>,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<{ status: "verified" | "contradicted" | "unverified"; confidence: number; reason?: string } | undefined> {
  const endpoint = resolveS1Endpoint();
  const model = resolveS1Model();
  const cacheKey = sha256Hex(`s1claim\0${endpoint}\0${model}\0${claim}\0${evidence.map(e => `${e.path}:${e.excerpt}`).join("|")}`);
  if (epistemicS1Cache.has(cacheKey)) return epistemicS1Cache.get(cacheKey);

  const res = await callSystemOne({
    apiKey,
    endpoint,
    model,
    timeoutMs: DEFAULT_S1_TIMEOUT_MS,
    signal,
    fetchImpl,
    state: { claim, evidence: evidence.slice(0, 8) },
    questions: {
      verdict: {
        type: "choice",
        instructions: "Does the supplied evidence verify, contradict, or leave unverified the claim?",
        criteria: {
          verified: "Evidence directly confirms the claim",
          contradicted: "Evidence directly contradicts the claim",
          unverified: "Evidence is insufficient to confirm or refute",
        },
      },
    },
  });
  if (!res.ok) return undefined;
  const verdict = res.answers.verdict as Record<string, unknown> | undefined;
  const choice = String(verdict?.choice ?? "unverified");
  const prob = Number(verdict?.probability ?? 0.7);
  const status = choice === "verified" || choice === "contradicted" ? choice : "unverified";
  const out = { status, confidence: prob };
  epistemicS1Cache.set(cacheKey, out);
  return out;
}
