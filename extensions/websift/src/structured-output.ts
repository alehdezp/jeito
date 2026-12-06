import type { LookupResult, SearchResult, Source, ToolDetails } from "./types.ts";

export const SEARCH_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["status", "results", "complete"],
  properties: {
    status: { type: "string", enum: ["success", "error"] },
    results: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["url", "title"],
        properties: {
          url: { type: "string" },
          title: { type: "string" },
          snippet: { type: "string" },
          date: { type: "string" },
        },
      },
    },
    complete: { type: "boolean" },
    error: { type: "string" },
  },
} as const;

export const LOOKUP_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["status", "source", "results", "page", "complete"],
  properties: {
    status: { type: "string", enum: ["success", "error"] },
    source: { type: "string" },
    results: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["title"],
        properties: {
          title: { type: "string" },
          url: { type: "string" },
          description: { type: "string" },
          version: { type: "string" },
        },
      },
    },
    page: { type: "number" },
    complete: { type: "boolean" },
    error: { type: "string" },
  },
} as const;

export const FETCH_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["status", "text", "pages"],
  properties: {
    status: { type: "string", enum: ["success", "partial", "error"] },
    text: { type: "string" },
    pages: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["url", "status"],
        properties: {
          url: { type: "string" },
          status: { type: "string" },
          cachePath: { type: "string" },
          htmlCachePath: { type: "string" },
          title: { type: "string" },
          error: { type: "string" },
        },
      },
    },
    error: { type: "string" },
  },
} as const;

export const ANSWER_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["status", "answer", "citations"],
  properties: {
    status: { type: "string", enum: ["success", "error"] },
    answer: { type: "string" },
    citations: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["url"],
        properties: {
          url: { type: "string" },
          title: { type: "string" },
        },
      },
    },
    data: {},
    error: { type: "string" },
  },
} as const;

export const CONTEXT7_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["status", "records"],
  properties: {
    status: { type: "string", enum: ["success", "error"] },
    text: { type: "string" },
    docsPath: { type: "string" },
    records: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["title"],
        properties: {
          title: { type: "string" },
          url: { type: "string" },
          id: { type: "string" },
          description: { type: "string" },
        },
      },
    },
    error: { type: "string" },
  },
} as const;

export function structuredSearchSuccess(results: SearchResult[]) {
  return {
    status: "success" as const,
    results: results.map((item) => ({
      url: item.url,
      title: item.title,
      ...(item.snippet ? { snippet: item.snippet } : {}),
      ...(item.publishedAt ? { date: item.publishedAt } : {}),
    })),
    complete: true,
  };
}

export function structuredSearchError(message: string) {
  return { status: "error" as const, results: [] as Array<{ url: string; title: string }>, complete: false, error: message };
}

export function structuredLookupSuccess(source: string, page: number, results: LookupResult[]) {
  return {
    status: "success" as const,
    source,
    results: results.map((item) => ({
      title: item.title,
      ...(item.url ? { url: item.url } : {}),
      ...(item.description ? { description: item.description } : {}),
      ...(typeof item.metadata?.version === "string" ? { version: item.metadata.version } : {}),
    })),
    page,
    complete: true,
  };
}

export function structuredLookupError(source: string, message: string) {
  return { status: "error" as const, source, results: [] as Array<{ title: string }>, page: 1, complete: false, error: message };
}
export function structuredFetchFromResult(text: string, details: ToolDetails) {
  const cacheEntries = Array.isArray((details as any).cache) ? ((details as any).cache as Array<{ url?: string; status?: string; path?: string; htmlPath?: string; failure?: { failureClass?: string; message?: string } }>) : [];
  const sources = details.sources ?? [];
  let pages: Array<{ url: string; status: string; cachePath?: string; htmlCachePath?: string; title?: string; error?: string }>;
  if (cacheEntries.length > 0 && details.operation !== "map") {
    const titleByUrl = new Map(sources.map((src) => [src.url, src.title]));
    pages = cacheEntries.map((entry) => {
      const url = entry.url ?? "";
      const failed = entry.status === "error" || Boolean(entry.failure);
      const title = titleByUrl.get(url);
      const errorMsg = entry.failure ? `${entry.failure.failureClass ?? "error"}: ${entry.failure.message ?? "fetch failed"}` : undefined;
      return {
        url,
        status: failed ? "error" : "ok",
        ...(entry.path ? { cachePath: entry.path } : {}),
        ...(entry.htmlPath ? { htmlCachePath: entry.htmlPath } : {}),
        ...(title ? { title } : {}),
        ...(errorMsg ? { error: errorMsg.slice(0, 240) } : {}),
      };
    });
  } else {
    const mapCachePath = cacheEntries[0]?.path;
    pages = sources.map((src: Source) => {
      const isLead = src.evidenceStatus === "lead" || details.operation === "map";
      const status = src.fetched ? "ok" : isLead ? "lead" : "error";
      return {
        url: src.url,
        status,
        ...(isLead && mapCachePath ? { cachePath: mapCachePath } : {}),
        ...(src.title ? { title: src.title } : {}),
        ...(status === "error" && src.passage ? { error: src.passage.slice(0, 240) } : {}),
      };
    });
  }
  if (details.failureClass || (details as any).crawlStatus === "failed") {
    const errMsg = details.failureClass
      ? `${details.failureClass}: ${details.recovery?.action ?? text.split("\n")[0] ?? "fetch failed"}`
      : `crawl failed: ${text.split("\n")[0] ?? "crawl failed"}`;
    return { status: "error" as const, text, pages, error: errMsg };
  }
  const hasFailedPage = pages.some((page) => page.status === "error");
  const hasOkPage = pages.some((page) => page.status === "ok" || page.status === "lead");
  const hasFailedTextSection = /^##\s+\d+\..*\[failed\]/m.test(text);
  const isPartial = details.status === "partial" || (hasFailedPage && hasOkPage) || (hasOkPage && hasFailedTextSection);
  return {
    status: (isPartial ? "partial" : hasFailedPage && pages.length > 0 ? "error" : "success") as "success" | "partial" | "error",
    text,
    pages,
  };
}

export function structuredAnswerSuccess(answer: string, sources: Source[], data?: unknown) {
  return {
    status: "success" as const,
    answer,
    citations: sources.map((src) => ({ url: src.url, ...(src.title ? { title: src.title } : {}) })),
    ...(data !== undefined ? { data } : {}),
  };
}

export function structuredAnswerError(message: string) {
  return { status: "error" as const, answer: "", citations: [] as Array<{ url: string }>, error: message };
}

export function structuredContext7Success(records: LookupResult[], text: string, docsPath?: string) {
  const hasDocs = records.some((record) => Boolean(record.content?.trim() || record.metadata?.structuredData));
  return {
    status: "success" as const,
    ...(hasDocs ? { text } : {}),
    ...(docsPath ? { docsPath } : {}),
    records: records.map((record) => {
      const id = [record.metadata?.resolvedLibraryId, record.metadata?.libraryId, record.metadata?.id].find((v) => typeof v === "string" && v.length > 0) as string | undefined;
      return {
        title: record.title,
        ...(record.url ? { url: record.url } : {}),
        ...(id ? { id } : {}),
        ...(record.description ? { description: record.description } : {}),
      };
    }),
  };
}

export function structuredContext7Error(message: string) {
  return { status: "error" as const, records: [] as Array<{ title: string }>, error: message };
}
