// ADR-001.003 owns the generic answer/specialist split and provider-citation evidence rights.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { renderWebAnswerCall, renderWebAnswerResult } from "../ui/tui-render.ts";
import { loadConfig, type WebConfig } from "../config.ts";
import { ProviderError, recoveryAdvice } from "../failures.ts";
import { formatAnswer } from "../output.ts";
import { AdapterRegistry } from "../registry.ts";
import { runWithFallback } from "../routing.ts";
import type { AnswerIntent, AnswerResult, Attempt, FailureClass, ToolDetails } from "../types.ts";
import { ANSWER_OUTPUT_SCHEMA, structuredAnswerError, structuredAnswerSuccess } from "../structured-output.ts";
import { normalizeWebAnswerArgs } from "../core/intent-normalizer.ts";

const DEFAULT_ANSWER_PROVIDER = "exa";

const parameters = Type.Object({
  question: Type.Optional(Type.String({ minLength: 1, description: "The question, stated concretely — \"what does GCF encoding do?\" returns citable specifics where \"GCF?\" returns generic summaries. Concrete questions make citations worth opening." })),
}, { additionalProperties: false });

type Params = { question?: string };

export function registerWebAnswer(pi: ExtensionAPI, registry: AdapterRegistry): void {
  pi.registerTool({
    name: "web_answer",
    label: "websift Answer",
    description: "Get a fast prose answer with provider citations when a ranked search list would slow you down. Follow citations with `web_fetch` when you need exact source verification, or use `web_search` + `web_fetch` or `$mini-research`/`$research` for multi-source synthesis. Example: `web_answer({question: 'what does GCF encoding do?'})` → answer + provider citations to fetch.",
    parameters,
    outputSchema: ANSWER_OUTPUT_SCHEMA,
    renderShell: "self",
    renderCall: renderWebAnswerCall as any,
    renderResult: renderWebAnswerResult as any,
    promptSnippet: "Use web_answer for a quick provisional take — fetch citations before relying.",
    promptGuidelines: ["Prefer context7 for unresolved library API contracts, or web_lookup when discovering an existing Pi extension/agent skill. Use one concrete question for provisional orientation when it can reveal terminology, sources, or a missing relationship. Treat the prose and citations as hypotheses: read decisive sources, check exact support and applicability, and update the unresolved questions. A missing fact in the generated answer is not evidence of absence. Continue with targeted reading/search or the appropriate research depth when consequential uncertainty remains."],
    prepareArguments(args: unknown) { return normalizeWebAnswerArgs(args) as Params; },
    async execute(_toolCallId: string, params: Params, signal: AbortSignal | undefined): Promise<{ content: [{ type: "text"; text: string }]; details: ToolDetails; structuredContent: unknown; isError?: boolean }> {
      const config = loadConfig();
      try {
        let normalized: Record<string, unknown>;
        try {
          normalized = normalizeWebAnswerArgs(params) as Record<string, unknown>;
        } catch (error) {
          throw new ProviderError("invalid_input", error instanceof Error ? error.message : String(error));
        }
        const question = typeof normalized.question === "string" ? normalized.question.trim() : "";
        if (!question) throw new ProviderError("invalid_input", "question cannot be blank");

        const intent: AnswerIntent = {
          operation: "answer",
          question,
          mode: "answer",
          provider: DEFAULT_ANSWER_PROVIDER,
        };
        const routed = await runWithFallback<AnswerResult>(registry, intent, config, { signal, timeoutMs: config.limits.timeoutMs, persist() {} });
        const sources = routed.value.sources;
        return {
          content: [{ type: "text", text: `Provisional provider answer — fetch decisive citations before relying on it.\n\n${formatAnswer(routed.value, sources, routed.provider, config.limits.inlineChars)}` }],
          details: {
            provider: routed.provider,
            attempts: routed.attempts,
            sources,
            fallbackOccurred: false,
            cached: false,
            warnings: [...config.warnings, ...(sources.some((source) => !source.fetched) ? ["unfetched_sources"] : [])],
            mode: "answer",
            model: routed.value.model,
            answer: routed.value.answer,
            structuredData: routed.value.structuredData,
            nativeResult: routed.value.nativeResult,
            ...(routed.value.reportedCostUsd !== undefined ? { reportedCostUsd: routed.value.reportedCostUsd } : {}),
          },
          structuredContent: structuredAnswerSuccess(routed.value.answer, sources, routed.value.structuredData),
        };
      } catch (error) {
        const failure = error instanceof ProviderError ? error : new ProviderError("network", error instanceof Error ? error.message : "Answer failed");
        return failed(failure.failureClass, failure.message, (error as { attempts?: Attempt[] }).attempts ?? [], config);
      }
    },
  } as any);
}

function failed(failureClass: FailureClass, message: string, attempts: Attempt[], config: WebConfig): { content: [{ type: "text"; text: string }]; details: ToolDetails; structuredContent: unknown; isError: true } {
  const provider = attempts.at(-1)?.provider ?? DEFAULT_ANSWER_PROVIDER;
  const recovery = recoveryAdvice(new ProviderError(failureClass, message), provider, config, "answer");
  return {
    isError: true,
    content: [{ type: "text", text: `web_answer failed: ${failureClass}. ${message}\nFix: ${recovery.action}` }],
    details: { provider, attempts, sources: [], fallbackOccurred: false, cached: false, warnings: config.warnings, failureClass, recovery },
    structuredContent: structuredAnswerError(`${failureClass}: ${message}`),
  };
}
