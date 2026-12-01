// M3 (2026-08-23): dedicated Context7 documentation tool — split out of web_lookup so
// library-doc retrieval gets a flat parameter surface with no dev knobs (rerank always
// on, excerpts always txt; complete raw body saves regardless).
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { renderContext7Call, renderContext7Result } from "../ui/tui-render.ts";
import { loadConfig } from "../config.ts";
import { ProviderError, recoveryAdvice } from "../failures.ts";
import { AdapterRegistry } from "../registry.ts";
import { runWithFallback } from "../routing.ts";
import type { Attempt, LookupIntent, LookupResult, ToolDetails } from "../types.ts";
import { cacheRoot } from "../fetch-cache.ts";
import { encodeGcfRecords } from "../gcf.ts";
import { CONTEXT7_OUTPUT_SCHEMA, structuredContext7Error, structuredContext7Success } from "../structured-output.ts";
import { normalizeContext7Args } from "../core/intent-normalizer.ts";

const CONTEXT7_DESCRIPTION = "Retrieve library documentation for an unresolved API question. Supply a library name, a specific question, and the installed version when known; unadvertised versions return candidates without fetching docs. Exact /owner/repo[@version] IDs bypass name resolution and override a separate version argument. Ambiguous names return candidates to select explicitly. Results identify the fetched library and retain the complete provider response at the printed Cache path. Use web_search for general web discovery and web_lookup for Pi extensions or agent skills.";

const parameters = Type.Object({
  library: Type.Optional(Type.String({ minLength: 1, description: "Library name — \"zod\", \"react\" — or exact \"/vercel/next.js@14\" id. Unambiguous names go straight to docs; ambiguous names reply with a candidate menu — put your chosen /owner/repo back here and re-call." })),
  query: Type.Optional(Type.String({ minLength: 1, description: "What you need from the docs — \"string email validation\", \"rules of hooks\". Required unless library is already an exact /owner/repo id." })),
  version: Type.Optional(Type.String({ description: "With a library name, pin docs to an advertised version (\"14.3.0\"); unadvertised versions return candidates without docs. Exact IDs override this argument: include the version in the ID." })),
  libraryId: Type.Optional(Type.String({ minLength: 1, description: "Re-call only: the /owner/repo[@version] id from a previous candidate menu — overrides library/version." })),
  mode: Type.Optional(Type.Union([Type.Literal("docs"), Type.Literal("resolve")], { description: "docs (default) retrieves documentation · resolve lists candidates only. You rarely need resolve — ambiguous names are handled automatically." })),
  topic: Type.Optional(Type.String({ description: "Optional: focus on one subtopic of large doc trees (\"cancellation\")." })),
}, { description: CONTEXT7_DESCRIPTION, additionalProperties: false });

type Params = { library?: string; query?: string; version?: string; libraryId?: string; mode?: "docs" | "resolve"; topic?: string };

function formatDocs(results: LookupResult[], inlineChars: number): string {
  const source = "context7";
  const retained = results.map((result) => ({
    title: result.title,
    url: result.url,
    libraryId: result.metadata?.resolvedLibraryId ?? result.metadata?.libraryId,
    docsPath: result.metadata?.docsPath,
    versionSelection: result.metadata?.versionSelection,
    requestedVersion: result.metadata?.requestedVersion,
  }));
  const structured = results.filter((result) => result.metadata?.structuredData !== undefined);
  if (structured.length) {
    return encodeGcfRecords(structured.map((result) => ({
      title: result.title, url: result.url, description: result.description,
      data: result.metadata?.structuredData,
    })), {
      maxChars: inlineChars,
      comments: ["Retrieved documentation; read docsPath for the complete raw body. exact-id overrides a separate requestedVersion."],
      metadata: { source, evidenceStatus: "fetched", retained },
    });
  }
  const candidateCommentLines = (items: LookupResult[]): string[] =>
    items.slice(0, 8).flatMap((item) => {
      const id = typeof item.metadata?.id === "string"
        ? item.metadata.id
        : typeof item.metadata?.resolvedLibraryId === "string"
          ? item.metadata.resolvedLibraryId
          : typeof item.metadata?.libraryId === "string"
            ? item.metadata.libraryId
            : undefined;
      if (!id) return [];
      const versions = Array.isArray(item.metadata?.versions)
        ? (item.metadata.versions as unknown[]).filter((v): v is string => typeof v === "string" && v.trim().length > 0).slice(0, 6)
        : [];
      const verText = versions.length ? ` · versions: ${versions.join(", ")}` : "";
      return [`Candidate: ${id}${verText}`];
    });
  if (results.some((result) => result.metadata?.versionNotFound)) {
    return encodeGcfRecords(results, {
      maxChars: inlineChars,
      comments: [
        "Requested version is not advertised — no documentation was fetched. Inspect versions[] and re-call with an advertised exact version, or correct the requested version.",
        ...candidateCommentLines(results),
      ],
      metadata: { source, evidenceStatus: "catalog", versionNotFound: true },
    });
  }
  if (results.length > 1 && results.some((result) => result.metadata?.needsResolution) && !results.some((result) => result.content)) {
    return encodeGcfRecords(results, {
      maxChars: inlineChars,
      comments: [
        "Multiple libraries match — inspect candidate identity and versions, pick one and put its id back in library. Do not select rank one automatically.",
        ...candidateCommentLines(results),
      ],
      metadata: { source, evidenceStatus: "catalog", needsResolution: true },
    });
  }
  if (results.some((result) => result.content)) {
    // Reserve evidence identity and continuation paths before spending the budget on prose.
    const receipt = ["Source: context7", "Evidence: fetched documentation", ...retained.map((item) => {
      const version = item.versionSelection === "exact-id"
        ? `Exact ID is authoritative.${item.requestedVersion ? ` Separate version ${JSON.stringify(item.requestedVersion)} was not applied; inspect the ID suffix.` : ""}`
        : item.versionSelection === "advertised"
          ? `Requested version ${JSON.stringify(item.requestedVersion)} matched an advertised version.`
          : "No separately validated version pin; inspect the library ID.";
      return `Library: ${JSON.stringify(item.libraryId ?? item.title)}${item.url ? `\nURL: ${item.url}` : ""}\nVersion: ${version}\nCache: ${item.docsPath ?? "(no retained path supplied)"}`;
    })].join("\n") + "\n\n";
    const body = results.map((result) => result.content ?? "").join("\n\n");
    const truncation = "\n\n[Inline excerpt truncated; read the Cache path for the complete body.]";
    if (receipt.length > inlineChars) {
      throw new ProviderError("unavailable", "Context7 evidence receipt exceeds limits.inlineChars; increase the output budget.");
    }
    if (receipt.length + body.length <= inlineChars) return receipt + body;
    const available = inlineChars - receipt.length - truncation.length;
    if (available < 0) return receipt; // The complete identity/path receipt still fits.
    return receipt + body.slice(0, available) + truncation;
  }
  return encodeGcfRecords(results, {
    maxChars: inlineChars,
    comments: ["Catalog records are discovery leads; inspect candidate identity before selecting one."],
    metadata: { source, evidenceStatus: "catalog" },
  });
}

export function registerContext7(pi: ExtensionAPI, registry: AdapterRegistry): void {
  pi.registerTool({
    name: "context7",
    label: "Context7 Library Docs",
    description: CONTEXT7_DESCRIPTION,
    parameters,
    outputSchema: CONTEXT7_OUTPUT_SCHEMA,
    renderShell: "self",
    renderCall: renderContext7Call as any,
    renderResult: renderContext7Result as any,
    promptSnippet: "For an unresolved third-party library API question, use context7 with the project version before guessing from memory or broad web results.",
    promptGuidelines: [`When implementing or debugging an unfamiliar third-party API, check the project version and use context7 for the unresolved contract before broad web discovery or memory-based code. Existing version-matched source may already answer it; do not repeat resolved work. For general web use web_search; for Pi extensions or agent skills use web_lookup. Use library + query + version for name resolution. With an exact ID, put any version pin in the ID itself; a separate version argument is overridden. Ambiguous candidates require an explicit identity/version choice. Read the printed Cache path for full documentation; retrieved context may cover only the question, not the entire library.`],
    prepareArguments(args: unknown) { return normalizeContext7Args(args) as Params; },
    async execute(_toolCallId: string, rawParams: Record<string, unknown>, signal: AbortSignal | undefined): Promise<{ content: [{ type: "text"; text: string }]; details: ToolDetails; structuredContent: unknown; isError?: boolean }> {
      const config = loadConfig();
      try {
        let params: Params;
        try {
          params = normalizeContext7Args(rawParams) as Params;
        } catch (error) {
          throw new ProviderError("invalid_input", error instanceof Error ? error.message : String(error));
        }
        for (const field of ["library", "query", "version", "libraryId", "topic"] as const) {
          const value = params[field];
          if (value !== undefined && (typeof value !== "string" || !value.trim())) {
            throw new ProviderError("invalid_input", `${field} must be a nonblank string when supplied.`);
          }
        }
        if (params.mode !== undefined && params.mode !== "docs" && params.mode !== "resolve") {
          throw new ProviderError("invalid_input", 'mode must be "docs" or "resolve".');
        }
        const suppliedQuery = typeof params.query === "string" ? params.query.trim() : "";
        const library = typeof params.library === "string" ? params.library.trim() : "";
        const libraryId = params.libraryId?.trim() || (library.startsWith("/") ? library : undefined);
        const exactById = Boolean(libraryId);
        if (!suppliedQuery && !exactById) {
          const failure = new ProviderError("invalid_input", 'query is required — e.g. {library:"zod", query:"string email validation"} — unless you pass an exact /owner/repo id.');
          const recovery = recoveryAdvice(failure, "context7", config);
          return { isError: true, content: [{ type: "text", text: `context7 failed: invalid_input. ${failure.message}\nFix: ${recovery.action}` }], details: { provider: "context7", attempts: [], sources: [], fallbackOccurred: false, cached: false, warnings: config.warnings, failureClass: failure.failureClass, recovery }, structuredContent: structuredContext7Error(`invalid_input: ${failure.message}`) };
        }
        const intent: LookupIntent = {
          operation: "lookup", source: "context7",
          query: suppliedQuery || "overview",
          library: libraryId ? undefined : library || undefined,
          version: params.version,
          page: 1,
          provider: "context7",
          context7: {
            ...(libraryId ? { libraryId } : {}),
            ...(params.mode ? { mode: params.mode } : {}),
            ...(params.topic?.trim() ? { topic: params.topic.trim() } : {}),
          },
        };
        const routed = await runWithFallback<LookupResult[]>(registry, intent, config, { signal, timeoutMs: config.limits.timeoutMs, persist() {}, root: cacheRoot(process.cwd()) });
        if (!routed.value.length) {
          const action = "Check the library/query spelling or use resolve mode with a different name; zero candidates bound only this Context7 search, not the ecosystem.";
          return { content: [{ type: "text", text: `Lookup completed: 0 records.\nSource: context7\nQuery: ${JSON.stringify(intent.query)}\nNext: ${action}` }], details: { provider: routed.provider, attempts: routed.attempts, sources: [], fallbackOccurred: false, cached: false, warnings: [...config.warnings], query: intent.query, resultCount: 0, records: [], evidenceStatus: "catalog" as const, recovery: { retryable: true, action } }, structuredContent: structuredContext7Success([], "", undefined) };
        }
        const evidenceSources = routed.value.map((result) => ({ url: result.url ?? `context7:${result.title}`, title: result.title, passage: result.description ?? result.content?.slice(0, 500), fetched: Boolean(result.content?.trim()), evidenceStatus: (result.content?.trim() ? "fetched" : "catalog") as "fetched" | "catalog", provider: routed.provider }));
        const docsPath = routed.value.find((result) => typeof result.metadata?.docsPath === "string")?.metadata?.docsPath as string | undefined;
        const text = formatDocs(routed.value, config.limits.inlineChars);
        return { content: [{ type: "text", text }], details: { provider: routed.provider, attempts: routed.attempts, sources: evidenceSources, fallbackOccurred: routed.attempts.some((attempt) => attempt.status === "failed"), cached: false, warnings: [...config.warnings], records: routed.value, ...(docsPath ? { docsPath } : {}) }, structuredContent: structuredContext7Success(routed.value, text, docsPath) };
      } catch (error) {
        const failure = error instanceof ProviderError ? error : new ProviderError("network", error instanceof Error ? error.message : "Context7 lookup failed");
        const attempts = (error as { attempts?: Attempt[] }).attempts ?? [];
        const recovery = recoveryAdvice(failure, "context7", config);
        return { isError: true, content: [{ type: "text", text: `context7 failed: ${failure.failureClass}. ${failure.message}\nFix: ${recovery.action}` }], details: { provider: "context7", attempts, sources: [], fallbackOccurred: attempts.some((attempt) => attempt.status === "failed"), cached: false, warnings: config.warnings, failureClass: failure.failureClass, recovery }, structuredContent: structuredContext7Error(`${failure.failureClass}: ${failure.message}`) };
      }
    },
  } as any);
}
