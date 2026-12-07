import { isAbsolute, relative } from "node:path";
import type { LspFileResult } from "./lsp-validation.ts";
import type { MutationResult } from "./mutation-result.ts";
import type { BatchReadResult, ReadExactResult } from "./read-renderer.ts";

const TYPED_FS_ITEM_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["path", "type"],
  properties: {
    path: { type: "string" },
    type: { type: "string", enum: ["file", "directory"] },
    size: { type: "number" },
    purpose: { type: "string" },
  },
} as const;

export const FIND_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["status", "complete", "entries"],
  properties: {
    ok: { type: "boolean" },
    status: { type: "string", enum: ["success", "warning", "error"] },
    complete: { type: "boolean" },
    entries: { type: "array", items: { type: "string" } },
    items: { type: "array", items: TYPED_FS_ITEM_SCHEMA },
    error: { type: "string" },
  },
} as const;

export const LS_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["status", "complete", "entries"],
  properties: {
    ok: { type: "boolean" },
    status: { type: "string", enum: ["success", "warning", "error"] },
    complete: { type: "boolean" },
    entries: { type: "array", items: { type: "string" } },
    items: { type: "array", items: TYPED_FS_ITEM_SCHEMA },
    error: { type: "string" },
  },
} as const;

export const DOCS_SEARCH_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["status", "complete", "page", "totalPages", "hits"],
  properties: {
    ok: { type: "boolean" },
    status: { type: "string", enum: ["success", "warning", "error"] },
    complete: { type: "boolean" },
    page: { type: "number" },
    totalPages: { type: "number" },
    hits: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["path", "selector"],
        properties: {
          path: { type: "string" },
          selector: { type: "string" },
          read_selector: { type: "string" },
          title: { type: "string" },
          lines: { type: "string" },
          score: { type: "number" },
          snippet: { type: "string" },
          authorityRole: { type: "string" },
          current: { type: "boolean" },
          superseded: { type: "boolean" },
          supersededBy: { type: "string" },
          status: { type: "string" },
          owns: { type: "string" },
          supersedes: { type: "array", items: { type: "string" } },
          amends: { type: "array", items: { type: "string" } },
          updated: { type: "string" },
          closureVia: { type: "string" },
          contentHash: { type: "string" },
          sourceUrl: { type: "string" },
        },
      },
    },
    conflicts: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["kind", "key", "reason", "claimA", "claimB"],
        properties: {
          kind: { type: "string" },
          key: { type: "string" },
          reason: { type: "string" },
          claimA: {
            type: "object",
            additionalProperties: false,
            required: ["path", "readSelector", "lines", "claim"],
            properties: {
              path: { type: "string" },
              readSelector: { type: "string" },
              lines: { type: "string" },
              claim: { type: "string" },
            },
          },
          claimB: {
            type: "object",
            additionalProperties: false,
            required: ["path", "readSelector", "lines", "claim"],
            properties: {
              path: { type: "string" },
              readSelector: { type: "string" },
              lines: { type: "string" },
              claim: { type: "string" },
            },
          },
        },
      },
    },
    closureComplete: { type: "boolean" },
    corpus: { type: "object" },
    citedPathsMissing: { type: "array", items: { type: "string" } },
    queries: { type: "array", items: { type: "string" } },
    view: { type: "string", enum: ["default", "claims"] },
    claimsLedger: { type: "object" },
    error: { type: "string" },
  },
} as const;

export const LSP_VALIDATE_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["status", "clean", "checked", "errors", "files"],
  properties: {
    ok: { type: "boolean" },
    status: { type: "string", enum: ["success", "warning", "error"] },
    clean: { type: "boolean" },
    checked: { type: "number" },
    errors: { type: "number" },
    changedOnly: { type: "boolean" },
    preExistingErrors: { type: "number" },
    preExistingOutsideTouched: { type: "number" },
    files: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["path", "status"],
        properties: {
          path: { type: "string" },
          status: { type: "string" },
          diagnostics: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["line", "severity", "message"],
              properties: {
                line: { type: "number" },
                column: { type: "number" },
                severity: { type: "number" },
                message: { type: "string" },
              },
            },
          },
        },
      },
    },
    skipped: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["path", "reason"],
        properties: {
          path: { type: "string" },
          reason: { type: "string" },
        },
      },
    },
    error: { type: "string" },
  },
} as const;

export const READ_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["status"],
  properties: {
    ok: { type: "boolean" },
    exists: { type: "boolean" },
    status: { type: "string", enum: ["success", "warning", "refused", "error"] },
    path: { type: "string" },
    hash: { type: "string" },
    text: { type: "string" },
    rawText: { type: "string" },
    raw: { type: "boolean" },
    full: { type: "boolean" },
    summarized: { type: "boolean" },
    seenPointers: { type: "array", items: { type: "string" } },
    edges: {
      type: "object",
      additionalProperties: false,
      properties: {
        imports: { type: "array", items: { type: "string" } },
        importers: { type: "array", items: { type: "string" } },
        totalImporters: { type: "number" },
        test: { type: "string" },
        stories: { type: "string" },
        docs: { type: "array", items: { type: "string" } },
        coupled: { type: "array", items: { type: "string" } },
        embeddedBy: { type: "array", items: { type: "string" } },
        boundaryDocs: { type: "array", items: { type: "string" } },
        implementers: { type: "array", items: { type: "string" } },
        siblingOutlier: { type: "string" },
      },
    },
    edgesElided: { type: "boolean" },
    expectation: {
      type: "object",
      additionalProperties: false,
      properties: {
        expr: { type: "string" },
        matched: { type: "boolean" },
        unverified: { type: "boolean" },
        summary: { type: "string" },
      },
    },
    image: {
      type: "object",
      additionalProperties: false,
      required: ["type", "data", "mimeType"],
      properties: {
        type: { type: "string", const: "image" },
        data: { type: "string" },
        mimeType: { type: "string" },
      },
    },
    eofLines: { type: "number" },
    files: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["path", "status"],
        properties: {
          ok: { type: "boolean" },
          path: { type: "string" },
          status: { type: "string" },
          hash: { type: "string" },
          text: { type: "string" },
          rawText: { type: "string" },
          raw: { type: "boolean" },
          summarized: { type: "boolean" },
          error: { type: "string" },
        },
      },
    },
    complete: { type: "boolean" },
    error: { type: "string" },
  },
} as const;

export const GREP_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["status", "mode", "complete"],
  properties: {
    ok: { type: "boolean" },
    status: { type: "string", enum: ["success", "warning", "error"] },
    mode: { type: "string", enum: ["matches", "ranked", "ast"] },
    syntax: { type: "string" },
    effectiveSyntax: { type: "string" },
    complete: { type: "boolean" },
    textFilesComplete: { type: "boolean" },
    text: { type: "string" },
    matches: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["path", "line", "text"],
        properties: {
          path: { type: "string" },
          line: { type: "number" },
          startLine: { type: "number" },
          endLine: { type: "number" },
          startByte: { type: "number" },
          endByte: { type: "number" },
          hash: { type: "string" },
          kind: { type: "string" },
          captures: { type: "object" },
          symbol: { type: "string" },
          text: { type: "string" },
        },
      },
    },
    totalMatches: { type: "number" },
    groups: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["path", "matches"],
        properties: {
          path: { type: "string" },
          matchCount: { type: "number" },
          fileLines: { type: "number" },
          hash: { type: "string" },
          scope: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["kind", "name", "startLine", "endLine"],
              properties: {
                kind: { type: "string" },
                name: { type: "string" },
                startLine: { type: "number" },
                endLine: { type: "number" },
              },
            },
          },
          readSelector: { type: "string" },
          matches: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["line", "text"],
              properties: {
                line: { type: "number" },
                text: { type: "string" },
              },
            },
          },
        },
      },
    },
    targets: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          target: { type: "string" },
          status: { type: "string" },
          matches: { type: "number" },
          path: { type: "string" },
          line: { type: "number" },
          endLine: { type: "number" },
          symbol: { type: "string" },
          kind: { type: "string" },
          score: { type: "number" },
          preview: { type: "string" },
        },
      },
    },
    connections: {
      type: "object",
      additionalProperties: false,
      properties: {
        definitions: { type: "array", items: { type: "string" } },
        callers: { type: "array", items: { type: "string" } },
        callees: { type: "array", items: { type: "string" } },
      },
    },
    conceptLeads: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["path", "line", "preview"],
        properties: {
          path: { type: "string" },
          symbol: { type: "string" },
          line: { type: "number" },
          preview: { type: "string" },
        },
      },
    },
    cursor: { type: "string" },
    partialReason: { type: "string" },
    skipped: { type: "number" },
    branchCounts: { type: "object" },
    patterns: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["pattern", "totalMatches", "complete"],
        properties: {
          pattern: { type: "string" },
          totalMatches: { type: "number" },
          complete: { type: "boolean" },
          files: { type: "number" },
          cursor: { type: "string" },
        },
      },
    },
    expectation: {
      type: "object",
      additionalProperties: false,
      properties: {
        expr: { type: "string" },
        matched: { type: "boolean" },
        unverified: { type: "boolean" },
        summary: { type: "string" },
      },
    },
    error: { type: "string" },
  },
} as const;

export const DIFF_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["status", "view", "complete", "changed", "text"],
  properties: {
    ok: { type: "boolean" },
    status: { type: "string", enum: ["success", "warning", "error"] },
    view: { type: "string" },
    complete: { type: "boolean" },
    changed: { type: "array", items: { type: "string" } },
    untrackedFiles: { type: "array", items: { type: "string" } },
    files: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["path", "status"],
        properties: {
          path: { type: "string" },
          status: { type: "string" },
          previousPath: { type: "string" },
          added: { type: "number" },
          deleted: { type: "number" },
          layer: { type: "string" },
        },
      },
    },
    symbols: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["path", "name", "change"],
        properties: {
          path: { type: "string" },
          name: { type: "string" },
          change: { type: "string" },
          start: { type: "number" },
          end: { type: "number" },
        },
      },
    },
    impact: {
      type: "object",
      additionalProperties: false,
      required: ["importers", "tests", "docs", "coupled"],
      properties: {
        importers: { type: "array", items: { type: "string" } },
        tests: { type: "array", items: { type: "string" } },
        docs: { type: "array", items: { type: "string" } },
        coupled: { type: "array", items: { type: "string" } },
        unmodifiedCallers: { type: "array", items: { type: "string" } },
      },
    },
    seams: {
      type: "object",
      additionalProperties: true,
      properties: {
        alerts: { type: "array" },
        untrackedArtifacts: { type: "array" },
        exportedSurface: { type: "array" },
        parallelImplementations: { type: "array" },
        compositionAndAuthTouches: { type: "object" },
        schemaAndMigrationSeams: { type: "object" },
        subsystemDocs: { type: "array" },
        scanned: { type: "number" },
        capped: { type: "boolean" },
        timedOut: { type: "boolean" },
        complete: { type: "boolean" },
        elapsedMs: { type: "number" },
      },
    },
    behavior: {
      type: "object",
      additionalProperties: true,
    },
    api: {
      type: "object",
      additionalProperties: true,
    },
    text: { type: "string" },
    error: { type: "string" },
  },
} as const;

export const EDIT_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["status", "files", "text"],
  properties: {
    ok: { type: "boolean" },
    status: { type: "string", enum: ["success", "partial", "error"] },
    files: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["path", "status", "effect"],
        properties: {
          path: { type: "string" },
          status: { type: "string" },
          effect: { type: "string" },
          hash: { type: "string" },
          beforeHash: { type: "string" },
        },
      },
    },
    text: { type: "string" },
    verify: {
      type: "object",
      additionalProperties: false,
      required: ["ok", "exitCode", "output"],
      properties: {
        ok: { type: "boolean" },
        exitCode: { type: ["number", "null"] },
        output: { type: "string" },
        timedOut: { type: "boolean" },
        status: { type: "string" },
        command: { type: "string" },
        runner: { type: "string" },
      },
    },
    shadowId: { type: "string" },
    scorecard: { type: "object" },
    parkedDraftId: { type: "string" },
    lspClean: { type: "boolean" },
    residue: { type: "array" },
    affectedTests: { type: "object" },
    unreadDependents: { type: "array", items: { type: "string" } },
    unverifiedModifiedFiles: { type: "number" },
    error: { type: "string" },
  },
} as const;

export const WRITE_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["status", "text"],
  properties: {
    ok: { type: "boolean" },
    status: { type: "string", enum: ["success", "partial", "error"] },
    path: { type: "string" },
    hash: { type: "string" },
    bytes: { type: "number" },
    files: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["path", "status", "effect"],
        properties: {
          path: { type: "string" },
          status: { type: "string" },
          effect: { type: "string" },
          hash: { type: "string" },
          bytes: { type: "number" },
        },
      },
    },
    verify: {
      type: "object",
      additionalProperties: false,
      required: ["ok", "exitCode", "output"],
      properties: {
        ok: { type: "boolean" },
        exitCode: { type: "number" },
        output: { type: "string" },
        timedOut: { type: "boolean" },
        status: { type: "string" },
        command: { type: "string" },
      },
    },
    lspClean: { type: "boolean" },
    lab: { type: "object" },
    text: { type: "string" },
    error: { type: "string" },
  },
} as const;

export function shortReason(value: unknown, fallback = "tool execution failed"): string {
  const raw = typeof value === "string" ? value : value instanceof Error ? value.message : String(value ?? "");
  const line = raw.split(/\r?\n/).map(s => s.trim()).find(Boolean) ?? fallback;
  return line.length > 240 ? `${line.slice(0, 237)}...` : line;
}

export function validationIssue(result: { content?: Array<{ text?: string }>; details?: any }): string {
  const issue = result?.details?.validation?.issue;
  if (typeof issue === "string" && issue.trim()) return shortReason(issue);
  return shortReason(result?.content?.[0]?.text, "invalid tool call");
}

export interface TypedFsItem {
  path: string;
  type: "file" | "directory";
  size?: number;
  purpose?: string;
}

function projectFsItems(raw: any[], trailingSlashDirs: boolean): { entries: string[]; items: TypedFsItem[] } {
  const entries: string[] = [];
  const items: TypedFsItem[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item) {
      const isDir = item.endsWith("/");
      entries.push(item);
      items.push({ path: item.replace(/\/+$/, ""), type: isDir ? "directory" : "file" });
    } else if (item && typeof item.path === "string" && item.path) {
      const isDir = item.kind === "directory" || item.kind === "dir" || item.type === "directory" || item.path.endsWith("/");
      const cleanPath = item.path.replace(/\/+$/, "");
      entries.push(trailingSlashDirs && isDir && !item.path.endsWith("/") ? `${item.path}/` : item.path);
      const size = typeof item.size === "number" && Number.isFinite(item.size)
        ? item.size
        : typeof item.bytes === "number" && Number.isFinite(item.bytes)
          ? item.bytes
          : undefined;
      items.push({
        path: cleanPath,
        type: isDir ? "directory" : "file",
        ...(size !== undefined ? { size } : {}),
      });
    }
  }
  return { entries, items };
}

export function structuredFindResult(nativeStructured: any, complete: boolean, maxEntries?: number) {
  const raw = Array.isArray(nativeStructured?.data?.entries) ? nativeStructured.data.entries : [];
  const projected = projectFsItems(raw, false);
  const truncatedByCap = typeof maxEntries === "number" && maxEntries > 0 && projected.entries.length > maxEntries;
  const entries = truncatedByCap ? projected.entries.slice(0, maxEntries) : projected.entries;
  const items = truncatedByCap ? projected.items.slice(0, maxEntries) : projected.items;
  const effectiveComplete = complete && !truncatedByCap;
  return {
    ok: true,
    status: (effectiveComplete ? "success" : "warning") as "success" | "warning",
    complete: effectiveComplete,
    entries,
    items,
  };
}

export function structuredFindError(reason: unknown) {
  return {
    ok: false,
    status: "error" as const,
    complete: false,
    entries: [] as string[],
    items: [] as TypedFsItem[],
    error: shortReason(reason),
  };
}

export function structuredLsResult(nativeStructured: any, complete: boolean, maxEntries?: number) {
  const raw = Array.isArray(nativeStructured?.data?.entries) ? nativeStructured.data.entries : [];
  const projected = projectFsItems(raw, true);
  const truncatedByCap = typeof maxEntries === "number" && maxEntries > 0 && projected.entries.length > maxEntries;
  const entries = truncatedByCap ? projected.entries.slice(0, maxEntries) : projected.entries;
  const items = truncatedByCap ? projected.items.slice(0, maxEntries) : projected.items;
  const effectiveComplete = complete && !truncatedByCap;
  return {
    ok: true,
    status: (effectiveComplete ? "success" : "warning") as "success" | "warning",
    complete: effectiveComplete,
    entries,
    items,
  };
}

export function structuredLsError(reason: unknown) {
  return {
    ok: false,
    status: "error" as const,
    complete: false,
    entries: [] as string[],
    items: [] as TypedFsItem[],
    error: shortReason(reason),
  };
}

export function structuredDocsSearchResult(input: {
  status: "success" | "warning" | "error";
  complete: boolean;
  page: number;
  totalPages: number;
  items: any[];
  conflicts?: any[];
  closureComplete?: boolean;
  corpus?: Record<string, unknown>;
  citedPathsMissing?: string[];
  queries?: string[];
  error?: string;
}) {
  const nonCurrentRoles = new Set(["historical", "historical_plan", "implementation_or_historical_plan", "deprecated", "superseded"]);
  const hits = input.items.map((item: any) => {
    const selector = String(item?.readSelector ?? item?.selector ?? "");
    const authorityRole = typeof item?.authorityRole === "string" && item.authorityRole ? item.authorityRole : undefined;
    const superseded = item?.superseded === true || authorityRole === "superseded" || Boolean(item?.supersededBy);
    const supersededBy = typeof item?.supersededBy === "string" && item.supersededBy.trim() ? item.supersededBy.trim() : undefined;
    const fm = item?.frontmatterMeta as { status?: string; owns?: string; supersedes?: string[]; supersededBy?: string[]; amends?: string[]; updated?: string } | undefined;
    const current = superseded
      ? false
      : typeof item?.current === "boolean"
        ? item.current
        : authorityRole !== undefined
          ? !nonCurrentRoles.has(authorityRole)
          : true;
    return {
      path: String(item?.path ?? ""),
      selector,
      read_selector: selector,
      ...(typeof item?.label === "string" && item.label ? { title: item.label } : {}),
      ...(item?.startLine && item?.endLine ? { lines: `${item.startLine}..${item.endLine}` } : {}),
      ...(Number.isFinite(item?.finalScore) ? { score: Number(Number(item.finalScore).toFixed(4)) } : {}),
      ...(typeof item?.snippet === "string" && item.snippet.trim() ? { snippet: item.snippet.trim() } : {}),
      ...(authorityRole ? { authorityRole } : {}),
      current,
      ...(superseded ? { superseded: true } : {}),
      ...(supersededBy ? { supersededBy } : {}),
      ...(fm?.status ? { status: fm.status } : {}),
      ...(fm?.owns ? { owns: fm.owns } : {}),
      ...(fm?.supersedes?.length ? { supersedes: fm.supersedes } : {}),
      ...(fm?.amends?.length ? { amends: fm.amends } : {}),
      ...(fm?.updated ? { updated: fm.updated } : {}),
      ...(typeof item?.closureVia === "string" && item.closureVia ? { closureVia: item.closureVia } : {}),
      ...(typeof item?.contentHash === "string" && item.contentHash ? { contentHash: item.contentHash } : {}),
      ...(typeof item?.sourceUrl === "string" && item.sourceUrl ? { sourceUrl: item.sourceUrl } : {}),
    };
  });
  return {
    ok: input.status !== "error",
    status: input.status,
    complete: input.complete,
    page: input.page,
    totalPages: input.totalPages,
    hits,
    ...(Array.isArray(input.conflicts) && input.conflicts.length > 0 ? { conflicts: input.conflicts } : {}),
    ...(typeof input.closureComplete === "boolean" ? { closureComplete: input.closureComplete } : {}),
    ...(input.corpus ? { corpus: input.corpus } : {}),
    ...(Array.isArray(input.citedPathsMissing) ? { citedPathsMissing: input.citedPathsMissing } : {}),
    ...(Array.isArray(input.queries) && input.queries.length > 0 ? { queries: input.queries } : {}),
    ...(input.error ? { error: shortReason(input.error) } : {}),
  };
}

export function structuredDocsSearchError(reason: unknown, page = 1, totalPages = 1) {
  return {
    ok: false,
    status: "error" as const,
    complete: false,
    page,
    totalPages,
    hits: [] as Array<{ path: string; selector: string; read_selector: string }>,
    error: shortReason(reason),
  };
}

export function structuredLspResult(
  files: LspFileResult[],
  envelopeStatus?: string,
  options?: { changedOnly?: boolean; preExistingErrors?: number; preExistingOutsideTouched?: number },
) {
  let checked = 0;
  let errors = 0;
  const skipped: Array<{ path: string; reason: string }> = [];
  const projected = files.map((file) => {
    if (file.status === "clean" || file.status === "diagnostics" || file.status === "error") checked++;
    if (file.status === "skipped" || file.status === "unsupported" || file.status === "unavailable") {
      skipped.push({ path: file.path, reason: file.note ?? file.status });
    }
    const diagnostics = file.diagnostics.map((d) => {
      const severity = typeof d.severity === "number" && Number.isFinite(d.severity) ? d.severity : 1;
      if (severity === 1) errors++;
      const start = (d.range as { start?: { line?: unknown; character?: unknown } } | undefined)?.start;
      const line = start && Number.isSafeInteger(start.line) ? Number(start.line) + 1 : 1;
      const column = start && Number.isSafeInteger(start.character) ? Number(start.character) + 1 : undefined;
      return {
        line,
        ...(column !== undefined ? { column } : {}),
        severity,
        message: String(d.message ?? "diagnostic"),
      };
    });
    if (file.status === "error" && !diagnostics.some(d => d.severity === 1)) {
      errors++;
      if (file.note) {
        diagnostics.push({ line: 1, severity: 1, message: file.note });
      }
    }
    return {
      path: file.path,
      status: file.status,
      ...(diagnostics.length ? { diagnostics } : {}),
    };
  });
  const clean = files.length > 0 && files.every((file) => file.status === "clean");
  const hasErrors = errors > 0;
  const status: "success" | "warning" | "error" =
    envelopeStatus === "error" || hasErrors ? "error" : clean ? "success" : "warning";
  return {
    ok: !hasErrors && status !== "error",
    status,
    clean,
    checked,
    errors,
    ...(options?.changedOnly ? { changedOnly: true, preExistingErrors: options.preExistingErrors ?? 0 } : {}),
    ...(typeof options?.preExistingOutsideTouched === "number" && options.preExistingOutsideTouched > 0
      ? { preExistingOutsideTouched: options.preExistingOutsideTouched }
      : {}),
    files: projected,
    skipped,
  };
}

export function structuredLspError(reason: unknown) {
  return {
    ok: false,
    status: "error" as const,
    clean: false,
    checked: 0,
    errors: 0,
    files: [] as Array<{ path: string; status: string }>,
    skipped: [] as Array<{ path: string; reason: string }>,
    error: shortReason(reason),
  };
}

export interface StructuredReadSingleImageResult {
  ok: true;
  exists: true;
  status: "success";
  path?: string;
  image: {
    type: "image";
    data: string;
    mimeType: string;
  };
  complete: true;
  rawText?: string;
}

export interface StructuredReadEdges {
  imports: string[];
  importers: string[];
  totalImporters?: number;
  test?: string;
  stories?: string;
  docs: string[];
  coupled?: string[];
  embeddedBy?: string[];
  boundaryDocs?: string[];
  implementers?: string[];
  siblingOutlier?: string;
}

export interface StructuredReadSingleTextResult {
  ok: true;
  exists: true;
  status: "success" | "warning";
  path?: string;
  hash?: string;
  text: string;
  rawText?: string;
  raw: boolean;
  full: boolean;
  summarized?: boolean;
  seenPointers?: string[];
  edges?: StructuredReadEdges;
  edgesElided?: boolean;
  complete: boolean;
}

export interface StructuredReadRefusedResult {
  ok: false;
  exists: boolean;
  status: "refused" | "warning";
  path?: string;
  text: string;
  raw?: boolean;
  full?: boolean;
  eofLines?: number;
  complete: false;
  error: string;
}

export type StructuredReadSingleResult =
  | StructuredReadSingleImageResult
  | StructuredReadSingleTextResult
  | StructuredReadRefusedResult;
export interface StructuredReadBatchFileItem {
  ok: boolean;
  path: string;
  status: BatchReadResult["files"][number]["status"];
  hash?: string;
  text?: string;
  rawText?: string;
  raw?: true;
  summarized?: boolean;
  error?: string;
}

export interface StructuredReadBatchResult {
  ok: boolean;
  status: "success" | "warning";
  files: StructuredReadBatchFileItem[];
  complete: boolean;
  text: string;
}

export function structuredReadSingle(
  result: ReadExactResult,
  extra?: { seenPointers?: string[]; edges?: StructuredReadEdges; edgesElided?: boolean; textSuffix?: string },
): StructuredReadSingleResult {
  if (result.image) {
    return {
      ok: true,
      exists: true,
      status: "success" as const,
      ...(result.displayPath ? { path: result.displayPath } : {}),
      image: {
        type: "image" as const,
        data: result.image.data,
        mimeType: result.image.mimeType,
      },
      complete: true,
    };
  }
  if (typeof result.eofLines === "number") {
    return {
      ok: false,
      exists: true,
      status: "warning" as const,
      ...(result.displayPath ? { path: result.displayPath } : {}),
      text: result.text,
      eofLines: result.eofLines,
      complete: false,
      error: shortReason(result.error ?? result.text),
    };
  }
  const isRefused = result.refused === true
    || /^\s*(?:The whole file was not delivered\.\n)?Read refused:/i.test(result.text);
  if (isRefused) {
    const reasonText = result.error ?? result.text;
    return {
      ok: false,
      exists: !/file not found|ENOENT/i.test(reasonText),
      status: "refused" as const,
      ...(result.displayPath ? { path: result.displayPath } : {}),
      text: result.text,
      ...(result.raw ? { raw: true } : {}),
      ...(result.full !== undefined ? { full: result.full } : {}),
      complete: false,
      error: shortReason(reasonText),
    };
  }
  const complete = result.complete !== undefined
    ? result.complete
    : Boolean(result.raw || (result.tag && !result.summarized && result.full !== false));
  const status: "success" | "warning" = complete ? "success" : "warning";
  const out: StructuredReadSingleTextResult = {
    ok: true,
    exists: true,
    status,
    ...(result.displayPath ? { path: result.displayPath } : {}),
    ...(result.tag ? { hash: result.tag } : {}),
    text: extra?.textSuffix ? `${result.text}\n${extra.textSuffix}` : result.text,
    raw: Boolean(result.raw),
    full: Boolean(
      result.full
      || (
        complete
        && !result.summarized
        && !result.raw
        && result.lineCount !== undefined
        && (
          result.lineCount === 0
          || (
            result.intervals?.length === 1
            && result.intervals[0]!.start === 1
            && result.intervals[0]!.end >= result.lineCount
          )
        )
      ),
    ),
    ...(result.summarized ? { summarized: true } : {}),
    ...(extra?.seenPointers?.length ? { seenPointers: extra.seenPointers } : {}),
    ...(extra?.edges ? { edges: extra.edges } : {}),
    ...(extra?.edgesElided ? { edgesElided: true } : {}),
    complete,
  };
  if (typeof result.rawText === "string" && !result.summarized) {
    // Keep rawText accessible in-process without doubling JSON.stringify wire payloads.
    Object.defineProperty(out, "rawText", {
      value: result.rawText,
      enumerable: false,
      configurable: true,
      writable: true,
    });
  }
  return out;
}

export function structuredReadBatch(result: BatchReadResult): StructuredReadBatchResult {
  const files = result.files.map((file): StructuredReadBatchFileItem => {
    const statusStr = String(file.status);
    const isRefused = statusStr === "refused"
      || Boolean(file.text && /^\s*(?:The whole file was not delivered\.\n)?Read refused:/i.test(file.text));
    const itemOk = file.status !== "error" && file.status !== "omitted" && !isRefused;
    const entry: StructuredReadBatchFileItem = {
      ok: itemOk,
      path: file.path ?? file.retrySelector,
      status: file.status,
      ...(file.tag && (file.status === "shown" || file.status === "shown_no_authority") ? { hash: file.tag } : {}),
      ...(typeof file.text === "string" ? { text: file.text } : {}),
      ...(file.raw ? { raw: true as const } : {}),
      ...(file.summarized ? { summarized: true } : {}),
      ...(file.reason ? { error: file.reason } : {}),
    };
    if (typeof file.rawText === "string" && !file.summarized && (file.status === "shown" || file.status === "shown_no_authority")) {
      Object.defineProperty(entry, "rawText", {
        value: file.rawText,
        enumerable: false,
        configurable: true,
        writable: true,
      });
    }
    return entry;
  });
  return {
    ok: files.length === 0 || files.some(f => f.ok),
    status: (result.complete ? "success" : "warning") as "success" | "warning",
    files,
    complete: result.complete,
    text: result.text,
  };
}

export function structuredReadError(
  reason: unknown,
  extra?: { exists?: boolean; path?: string; status?: "error" | "refused" },
) {
  return {
    ok: false,
    ...(extra?.exists !== undefined ? { exists: extra.exists } : {}),
    ...(extra?.path ? { path: extra.path } : {}),
    status: (extra?.status ?? "error") as "error" | "refused",
    complete: false as const,
    error: shortReason(reason),
  };
}

export interface StructuredGrepMatchRow {
  path: string;
  line: number;
  symbol?: string;
  text: string;
}

export function extractGrepMatches(nativeData: any): StructuredGrepMatchRow[] {
  const matches: StructuredGrepMatchRow[] = [];
  if (Array.isArray(nativeData?.groups)) {
    for (const group of nativeData.groups) {
      const groupPath = typeof group?.path === "string" ? group.path : "";
      const groupSymbol = typeof group?.owner?.name === "string" && group.owner.name
        ? group.owner.name
        : Array.isArray(group?.outline) && group.outline.length && typeof group.outline.at(-1)?.name === "string"
          ? String(group.outline.at(-1).name)
          : undefined;
      if (!Array.isArray(group?.matches)) continue;
      for (const row of group.matches) {
        const path = typeof row?.path === "string" ? row.path : groupPath;
        const line = Number(row?.line);
        const text = typeof row?.text === "string" ? row.text : "";
        const symbol = typeof row?.owner?.name === "string" && row.owner.name
          ? row.owner.name
          : typeof row?.symbol === "string" && row.symbol
            ? row.symbol
            : groupSymbol;
        if (path && Number.isFinite(line)) {
          matches.push({ path, line, ...(symbol ? { symbol } : {}), text });
        }
      }
    }
    return matches;
  }
  if (Array.isArray(nativeData?.matches)) {
    for (const row of nativeData.matches) {
      const path = typeof row?.path === "string" ? row.path : typeof row?.location?.path === "string" ? row.location.path : "";
      const line = Number(row?.line ?? row?.location?.start);
      const text = typeof row?.text === "string" ? row.text : "";
      const symbol = typeof row?.symbol === "string" && row.symbol
        ? row.symbol
        : typeof row?.owner?.name === "string" && row.owner.name
          ? row.owner.name
          : undefined;
      if (path && Number.isFinite(line)) {
        matches.push({ path, line, ...(symbol ? { symbol } : {}), text });
      }
    }
  }
  return matches;
}

export interface GrepFileMeta {
  hash?: string;
  fileLines?: number;
  lines?: string[];
}

export interface GrepConnections {
  definitions?: string[];
  callers?: string[];
  callees?: string[];
}

export function extractGrepGroups(nativeData: any, fileMeta?: Map<string, GrepFileMeta>) {
  if (!Array.isArray(nativeData?.groups)) return undefined;
  const out: Array<{
    path: string;
    matchCount: number;
    fileLines?: number;
    hash?: string;
    scope?: Array<{ kind: string; name: string; startLine: number; endLine: number }>;
    readSelector?: string;
    matches: Array<{ line: number; text: string }>;
  }> = [];
  const byPath = new Map<string, {
    entry: (typeof out)[number];
    seenLines: Set<number>;
    explicitCount: number;
  }>();
  for (const group of nativeData.groups) {
    const path = typeof group?.path === "string" ? group.path : "";
    if (!path) continue;
    const rawMatches = Array.isArray(group?.matches) ? group.matches : [];
    const matches: Array<{ line: number; text: string }> = [];
    for (const row of rawMatches) {
      const line = Number(row?.line);
      const text = typeof row?.text === "string" ? row.text : "";
      if (Number.isFinite(line)) matches.push({ line, text });
    }
    const rawExplicitCount = Number(group?.matchCount);
    const explicitCount = Number.isFinite(rawExplicitCount) && rawExplicitCount >= 0 ? Math.trunc(rawExplicitCount) : 0;
    const rawOutline = Array.isArray(group?.outline) && group.outline.length
      ? group.outline
      : group?.owner ? [group.owner] : [];
    const scope: Array<{ kind: string; name: string; startLine: number; endLine: number }> = [];
    for (const item of rawOutline) {
      const kind = typeof item?.kind === "string" ? item.kind : "";
      const name = typeof item?.name === "string" ? item.name : "";
      const startLine = Number(item?.start ?? item?.startLine);
      const endLine = Number(item?.end ?? item?.endLine ?? startLine);
      if (kind && name && Number.isFinite(startLine) && Number.isFinite(endLine) && startLine >= 1 && endLine >= startLine) {
        scope.push({ kind, name, startLine, endLine });
      }
    }
    const meta = fileMeta?.get(path);
    const inner = scope.at(-1);
    let readSelector: string | undefined;
    if (inner && inner.endLine - inner.startLine + 1 <= 120) {
      readSelector = `${path}:${inner.startLine}..${inner.endLine}`;
    } else if (matches.length > 0) {
      const minLine = Math.min(...matches.map(m => m.line));
      const maxLine = Math.max(...matches.map(m => m.line));
      const start = Math.max(1, minLine - 10);
      const rawEnd = meta?.fileLines ? Math.min(meta.fileLines, maxLine + 10) : maxLine + 10;
      const end = Math.min(rawEnd, start + 119);
      readSelector = `${path}:${start}..${end}`;
    }
    const existing = byPath.get(path);
    if (!existing) {
      const seenLines = new Set<number>();
      const dedupedMatches: Array<{ line: number; text: string }> = [];
      for (const m of matches) {
        if (seenLines.has(m.line)) continue;
        seenLines.add(m.line);
        dedupedMatches.push(m);
      }
      const entry: (typeof out)[number] = {
        path,
        matchCount: Math.max(dedupedMatches.length, explicitCount),
        ...(typeof meta?.fileLines === "number" && Number.isFinite(meta.fileLines) ? { fileLines: meta.fileLines } : {}),
        ...(typeof meta?.hash === "string" && meta.hash ? { hash: meta.hash } : {}),
        ...(scope.length ? { scope } : {}),
        ...(readSelector ? { readSelector } : {}),
        matches: dedupedMatches,
      };
      out.push(entry);
      byPath.set(path, { entry, seenLines, explicitCount });
    } else {
      for (const m of matches) {
        if (existing.seenLines.has(m.line)) continue;
        existing.seenLines.add(m.line);
        existing.entry.matches.push(m);
      }
      existing.explicitCount += explicitCount;
      existing.entry.matchCount = Math.max(existing.entry.matches.length, existing.explicitCount);
      if (!existing.entry.readSelector && readSelector) existing.entry.readSelector = readSelector;
      if (!existing.entry.scope && scope.length) existing.entry.scope = scope;
    }
  }
  return out;
}

export function extractGrepTargets(nativeData: any) {
  if (!Array.isArray(nativeData?.targets)) return undefined;
  const out: Array<{ target: string; status: string; matches: number }> = [];
  for (const row of nativeData.targets) {
    const target = typeof row?.requested === "string" && row.requested
      ? row.requested
      : typeof row?.canonical === "string" && row.canonical
        ? row.canonical
        : typeof row?.target === "string" ? row.target : "";
    if (!target) continue;
    const status = typeof row?.outcome === "string" && row.outcome
      ? row.outcome
      : typeof row?.status === "string" && row.status ? row.status : "searched";
    const count = Number(row?.occurrences ?? row?.matches ?? 0);
    out.push({ target, status, matches: Number.isFinite(count) ? count : 0 });
  }
  return out;
}

export interface GrepConceptLead {
  path: string;
  symbol?: string;
  line: number;
  preview: string;
}

export interface GrepRankedTarget {
  path: string;
  line: number;
  endLine?: number;
  symbol?: string;
  kind?: string;
  score?: number;
  preview?: string;
}

export function extractGrepRankedTargets(nativeData: any, root?: string): GrepRankedTarget[] {
  const rows = Array.isArray(nativeData?.matches) ? nativeData.matches : [];
  const out: GrepRankedTarget[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const loc = row.location && typeof row.location === "object" ? row.location : undefined;
    const rawPath = typeof loc?.path === "string" && loc.path
      ? loc.path
      : typeof row.path === "string" && row.path
        ? row.path
        : "";
    if (!rawPath) continue;
    let path = rawPath.replace(/\\/g, "/");
    if (root && isAbsolute(rawPath)) {
      const rel = relative(root, rawPath).replace(/\\/g, "/");
      if (rel && !rel.startsWith("..") && !isAbsolute(rel)) path = rel;
    }
    path = path.replace(/^\.\//, "");
    const rawLine = Number(row.line ?? loc?.start ?? row.start ?? 1);
    const line = Number.isFinite(rawLine) && rawLine >= 1 ? Math.floor(rawLine) : 1;
    const rawEnd = Number(row.endLine ?? loc?.end ?? row.end);
    const endLine = Number.isFinite(rawEnd) && rawEnd >= line ? Math.floor(rawEnd) : undefined;
    const rawSymbol = String(row.symbol ?? row.name ?? loc?.label ?? "").trim();
    const symbol = rawSymbol || undefined;
    const rawKind = String(row.kind ?? row.sourceIdentity?.syntaxKind ?? row.role ?? loc?.role ?? "").trim();
    const kind = rawKind ? rawKind.replace(/_(?:definition|declaration|item|statement)$/i, "") : undefined;
    const rawScore = row.score !== undefined && row.score !== null ? Number(row.score) : NaN;
    const score = Number.isFinite(rawScore) ? rawScore : undefined;
    const rawPreview = String(row.preview ?? row.snippet ?? row.excerpt ?? row.text ?? "").trim().replace(/\s+/g, " ");
    const preview = rawPreview ? rawPreview.slice(0, 180) : undefined;
    const key = `${path}:${line}:${symbol ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      path,
      line,
      ...(endLine !== undefined ? { endLine } : {}),
      ...(symbol ? { symbol } : {}),
      ...(kind ? { kind } : {}),
      ...(score !== undefined ? { score } : {}),
      ...(preview ? { preview } : {}),
    });
  }
  return out;
}

export function structuredGrepMatches(input: {
  status: "success" | "warning" | "error";
  complete: boolean;
  text?: string;
  nativeData: any;
  fileMeta?: Map<string, GrepFileMeta>;
  connections?: GrepConnections;
  conceptLeads?: GrepConceptLead[];
  error?: string;
  maxMatches?: number;
  maxTextChars?: number;
  nativeTotal?: number;
  effectiveSyntax?: "literal" | "regex" | "symbol" | "auto";
}) {
  const cursor = typeof input.nativeData?.cursor === "string" && input.nativeData.cursor ? input.nativeData.cursor : undefined;
  const allMatches = extractGrepMatches(input.nativeData);
  const rawTotal = Number(input.nativeData?.totalMatches ?? input.nativeTotal ?? allMatches.length);
  const totalMatches = Math.max(allMatches.length, Number.isFinite(rawTotal) ? rawTotal : allMatches.length);
  const cappedByMaxMatches = typeof input.maxMatches === "number" && input.maxMatches > 0 && allMatches.length > input.maxMatches;
  const matches = cappedByMaxMatches ? allMatches.slice(0, input.maxMatches) : allMatches;
  const rawGroups = extractGrepGroups(input.nativeData, input.fileMeta);
  let groups = rawGroups;
  if (cappedByMaxMatches && Array.isArray(rawGroups)) {
    let remaining = input.maxMatches!;
    const boundedGroups: typeof rawGroups = [];
    for (const g of rawGroups) {
      if (remaining <= 0) break;
      if (g.matches.length <= remaining) {
        boundedGroups.push(g);
        remaining -= g.matches.length;
      } else {
        boundedGroups.push({ ...g, matches: g.matches.slice(0, remaining) });
        remaining = 0;
      }
    }
    groups = boundedGroups;
  }
  const targets = extractGrepTargets(input.nativeData);
  const hasConnections = input.connections && (
    (input.connections.definitions?.length ?? 0) > 0
    || (input.connections.callers?.length ?? 0) > 0
    || (input.connections.callees?.length ?? 0) > 0
  );
  let boundedText = input.text;
  if (typeof boundedText === "string" && typeof input.maxTextChars === "number" && input.maxTextChars > 0 && boundedText.length > input.maxTextChars) {
    const suffix = "\n...[preview truncated; inspect structured matches[]]";
    const keep = Math.max(0, input.maxTextChars - suffix.length);
    boundedText = `${boundedText.slice(0, keep)}${suffix}`;
  }
  const effectiveComplete = input.complete && !cappedByMaxMatches;
  const effectiveStatus: "success" | "warning" =
    input.status === "error" ? "warning" : effectiveComplete ? input.status : "warning";
  const finalStatus: "success" | "warning" | "error" =
    input.status === "error" ? "error" : effectiveStatus;
  const nonBinaryIncomplete = input.nativeData?.coverage?.nonBinaryIncomplete === true
    || input.nativeData?.coverage?.targetsComplete === false;
  const nativeProvedBinaryOnly =
    input.nativeData?.coverage?.targetsComplete === true
    && input.nativeData?.coverage?.nonBinaryIncomplete === false
    && Number(input.nativeData?.coverage?.binarySkipped ?? 0) > 0;
  let partialReason: string | undefined;
  let skippedCount: number | undefined;
  let binaryOnlySkipped = false;
  if (!effectiveComplete && !cursor && !cappedByMaxMatches && !Boolean(input.nativeData?.coverage?.more)) {
    const rawTargets = Array.isArray(input.nativeData?.targets) ? input.nativeData.targets : [];
    const skippedReasonRe = /(?:^|:\s*)(?:oversized|binary(?:_nul)?|invalid_utf8|generated|minified)\b/i;
    const binaryOnlyReasonRe = /(?:^|:\s*)binary(?:_nul)?\b/i;
    let totalSkipped = 0;
    let allReasonsAreSkipped = true;
    let allReasonsAreBinaryOnly = !nonBinaryIncomplete;
    let sawSkipSignal = false;
    let sawExplicitReason = false;
    for (const row of rawTargets) {
      const outcome = String(row?.outcome ?? row?.status ?? "");
      const candidates = Number(row?.candidates);
      const searched = Number(row?.searched);
      const diff = Number.isFinite(candidates) && Number.isFinite(searched) && candidates > searched
        ? candidates - searched
        : 0;
      const reasons = Array.isArray(row?.reasons) ? row.reasons.map(String).filter(Boolean) : [];
      if (outcome === "partial" || outcome === "skipped" || diff > 0 || reasons.length > 0) {
        if (reasons.length > 0) {
          sawExplicitReason = true;
          if (reasons.every((reason: string) => skippedReasonRe.test(reason))) {
            sawSkipSignal = true;
            if (!reasons.every((reason: string) => binaryOnlyReasonRe.test(reason))) {
              allReasonsAreBinaryOnly = false;
            }
          } else {
            allReasonsAreSkipped = false;
            allReasonsAreBinaryOnly = false;
          }
        }
        totalSkipped += diff > 0 ? diff : reasons.length;
      } else if (outcome && outcome !== "searched" && outcome !== "complete" && outcome !== "ok") {
        allReasonsAreSkipped = false;
        allReasonsAreBinaryOnly = false;
      }
    }
    const exceptional = Array.isArray(input.nativeData?.exceptions)
      ? input.nativeData.exceptions
      : (Array.isArray(input.nativeData?.exceptional) ? input.nativeData.exceptional : []);
    if (exceptional.length > 0) {
      sawExplicitReason = true;
      if (exceptional.every((item: any) => skippedReasonRe.test(String(item?.reason ?? item ?? "")))) {
        sawSkipSignal = true;
        if (totalSkipped === 0) totalSkipped = exceptional.length;
        if (!exceptional.every((item: any) => binaryOnlyReasonRe.test(String(item?.reason ?? item ?? "")))) {
          allReasonsAreBinaryOnly = false;
        }
      } else {
        allReasonsAreSkipped = false;
        allReasonsAreBinaryOnly = false;
      }
    }
    const omittedExceptions = Number(input.nativeData?.coverage?.omittedExceptions ?? 0);
    if (Number.isFinite(omittedExceptions) && omittedExceptions > 0) {
      if (totalSkipped === 0) totalSkipped = omittedExceptions;
      if (!nativeProvedBinaryOnly) {
        allReasonsAreBinaryOnly = false;
      }
    }
    if (allReasonsAreSkipped && sawSkipSignal && totalSkipped > 0) {
      partialReason = "skipped_oversized_or_binary_files";
      skippedCount = totalSkipped;
      binaryOnlySkipped = allReasonsAreBinaryOnly && (sawExplicitReason || nativeProvedBinaryOnly);
    }
  }
  const textFilesComplete = finalStatus !== "error"
    && !nonBinaryIncomplete
    && (effectiveComplete || binaryOnlySkipped);
  const effectiveSyntax = input.effectiveSyntax
    ?? (typeof input.nativeData?.resolvedSyntax === "string" ? input.nativeData.resolvedSyntax : undefined)
    ?? (typeof input.nativeData?.syntax === "string" ? input.nativeData.syntax : undefined);
  return {
    ok: finalStatus !== "error",
    status: finalStatus,
    mode: "matches" as const,
    ...(effectiveSyntax ? { syntax: effectiveSyntax, effectiveSyntax } : {}),
    complete: effectiveComplete,
    textFilesComplete,
    ...(boundedText !== undefined ? { text: boundedText } : {}),
    matches,
    totalMatches,
    ...(groups ? { groups } : {}),
    ...(targets ? { targets } : {}),
    ...(hasConnections ? { connections: input.connections } : {}),
    ...(input.conceptLeads?.length ? { conceptLeads: input.conceptLeads } : {}),
    ...(cursor ? { cursor } : {}),
    ...(partialReason ? { partialReason } : {}),
    ...(skippedCount !== undefined ? { skipped: skippedCount } : {}),
    ...(input.error ? { error: shortReason(input.error) } : {}),
  };
}

export function structuredGrepRanked(input: {
  status: "success" | "warning" | "error";
  complete: boolean;
  text: string;
  nativeData?: any;
  rankedTargets?: GrepRankedTarget[];
  connections?: GrepConnections;
  conceptLeads?: GrepConceptLead[];
  root?: string;
  cursor?: string;
  error?: string;
}) {
  const targets = input.rankedTargets && input.rankedTargets.length > 0
    ? input.rankedTargets
    : extractGrepRankedTargets(input.nativeData, input.root);
  const hasConnections = input.connections && (
    (input.connections.definitions?.length ?? 0) > 0
    || (input.connections.callers?.length ?? 0) > 0
    || (input.connections.callees?.length ?? 0) > 0
  );
  return {
    ok: input.status !== "error",
    status: input.status,
    mode: "ranked" as const,
    complete: input.complete,
    text: input.text,
    targets,
    ...(hasConnections ? { connections: input.connections } : {}),
    ...(input.conceptLeads?.length ? { conceptLeads: input.conceptLeads } : {}),
    ...(input.cursor ? { cursor: input.cursor } : {}),
    ...(input.error ? { error: shortReason(input.error) } : {}),
  };
}

export function structuredGrepError(mode: "matches" | "ranked", reason: unknown) {
  return {
    ok: false,
    status: "error" as const,
    mode,
    complete: false,
    ...(mode === "matches" ? { matches: [] as Array<{ path: string; line: number; text: string }> } : {}),
    error: shortReason(reason),
  };
}

export function extractPatchChangedPaths(stdout: string): string[] {
  const changed: string[] = [];
  const seen = new Set<string>();
  const add = (value: string) => {
    const clean = value.trim().replace(/^"|"$/g, "").replace(/^\.\//, "");
    if (!clean || clean === "/dev/null" || seen.has(clean)) return;
    seen.add(clean);
    changed.push(clean);
  };
  let oldPath = "";
  for (const line of stdout.split(/\r?\n/)) {
    const gitMatch = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (gitMatch) {
      oldPath = gitMatch[1]!;
      add(gitMatch[2]!);
      continue;
    }
    const oldMatch = /^---\s+(?:a\/)?(.+)$/.exec(line);
    if (oldMatch) {
      oldPath = oldMatch[1] === "/dev/null" ? "" : oldMatch[1]!;
      continue;
    }
    const newMatch = /^\+\+\+\s+(?:b\/)?(.+)$/.exec(line);
    if (newMatch) {
      add(newMatch[1] === "/dev/null" ? oldPath : newMatch[1]!);
    }
  }
  return changed;
}

export function extractDiffChangedPaths(result: any, fallback: string[] = []): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (value: unknown) => {
    if (typeof value !== "string") return;
    const clean = value.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    out.push(clean);
  };
  const exactFiles = result?.details?.diff?.exactFiles;
  if (Array.isArray(exactFiles)) for (const file of exactFiles) add(file);
  const nativeData = result?.details?.native?.data;
  if (Array.isArray(nativeData?.files)) {
    for (const file of nativeData.files) add(typeof file === "string" ? file : file?.path);
  }
  if (Array.isArray(nativeData?.changes)) {
    for (const change of nativeData.changes) add(change?.path);
  }
  if (Array.isArray(nativeData?.symbols)) {
    for (const symbol of nativeData.symbols) add(symbol?.location?.path);
  }
  if (out.length === 0) {
    for (const item of fallback) add(item);
  }
  return out;
}

export interface StructuredDiffFileItem {
  path: string;
  status: string;
  previousPath?: string;
  added?: number;
  deleted?: number;
  layer?: string;
}

export interface StructuredDiffSymbolItem {
  path: string;
  name: string;
  change: string;
  start?: number;
  end?: number;
}

export interface StructuredDiffImpact {
  importers: string[];
  tests: string[];
  docs: string[];
  coupled: string[];
  unmodifiedCallers?: string[];
}

export function structuredDiffResult(input: {
  status: "success" | "warning" | "error";
  view: string;
  complete: boolean;
  changed: string[];
  untrackedFiles?: string[];
  files?: StructuredDiffFileItem[];
  symbols?: StructuredDiffSymbolItem[];
  impact?: StructuredDiffImpact;
  seams?: Record<string, unknown>;
  behavior?: Record<string, unknown>;
  api?: Record<string, unknown>;
  text: string;
  error?: string;
}) {
  const untracked = Array.isArray(input.untrackedFiles)
    ? [...new Set(input.untrackedFiles.filter((item) => typeof item === "string" && item.length > 0))]
    : [];
  const files = Array.isArray(input.files) && input.files.length > 0
    ? input.files
        .filter((f) => f && typeof f.path === "string" && f.path.length > 0)
        .map((f) => ({
          path: f.path,
          status: typeof f.status === "string" && f.status ? f.status : "M",
          ...(typeof f.previousPath === "string" && f.previousPath ? { previousPath: f.previousPath } : {}),
          ...(typeof f.added === "number" && Number.isFinite(f.added) ? { added: f.added } : {}),
          ...(typeof f.deleted === "number" && Number.isFinite(f.deleted) ? { deleted: f.deleted } : {}),
          ...(typeof f.layer === "string" && f.layer ? { layer: f.layer } : {}),
        }))
    : undefined;
  const symbols = Array.isArray(input.symbols) && input.symbols.length > 0
    ? input.symbols
        .filter((s) => s && typeof s.path === "string" && s.path.length > 0 && typeof s.name === "string" && s.name.length > 0)
        .map((s) => ({
          path: s.path,
          name: s.name,
          change: typeof s.change === "string" && s.change ? s.change : "changed",
          ...(typeof s.start === "number" && Number.isFinite(s.start) ? { start: s.start } : {}),
          ...(typeof s.end === "number" && Number.isFinite(s.end) ? { end: s.end } : {}),
        }))
    : undefined;
  const unmodifiedCallers = Array.isArray(input.impact?.unmodifiedCallers)
    ? [...new Set(input.impact.unmodifiedCallers.filter((x) => typeof x === "string" && x.length > 0))]
    : [];
  const impact = input.impact
    ? {
        importers: [...new Set((input.impact.importers ?? []).filter((x) => typeof x === "string" && x.length > 0))],
        tests: [...new Set((input.impact.tests ?? []).filter((x) => typeof x === "string" && x.length > 0))],
        docs: [...new Set((input.impact.docs ?? []).filter((x) => typeof x === "string" && x.length > 0))],
        coupled: [...new Set((input.impact.coupled ?? []).filter((x) => typeof x === "string" && x.length > 0))],
        ...(unmodifiedCallers.length > 0 ? { unmodifiedCallers } : {}),
      }
    : undefined;
  const seams = input.seams && typeof input.seams === "object" ? input.seams : undefined;
  const behavior = input.behavior && typeof input.behavior === "object" ? input.behavior : undefined;
  const api = input.api && typeof input.api === "object" ? input.api : undefined;
  return {
    ok: input.status !== "error",
    status: input.status,
    view: input.view,
    complete: input.complete,
    changed: [...new Set(input.changed.filter((item) => typeof item === "string" && item.length > 0))],
    ...(untracked.length > 0 ? { untrackedFiles: untracked } : {}),
    ...(files ? { files } : {}),
    ...(symbols ? { symbols } : {}),
    ...(impact ? { impact } : {}),
    ...(seams ? { seams } : {}),
    ...(behavior ? { behavior } : {}),
    ...(api ? { api } : {}),
    text: input.text,
    ...(input.error ? { error: shortReason(input.error) } : {}),
  };
}

export function structuredDiffError(view: string, text: string, reason?: unknown) {
  return {
    ok: false,
    status: "error" as const,
    view,
    complete: false,
    changed: [] as string[],
    text,
    error: shortReason(reason ?? text),
  };
}

export interface EditVerifyResult {
  ok: boolean;
  exitCode: number | null;
  output: string;
  timedOut?: boolean;
  status?: string;
  command?: string;
  runner?: string;
}

export function structuredEditResult(result: MutationResult, verify?: EditVerifyResult) {
  const files = result.details.files.map((file) => ({
    path: file.path,
    status: file.status,
    effect: file.effect,
    ...(typeof file.hash === "string" ? { hash: file.hash } : {}),
    ...(typeof file.beforeHash === "string" ? { beforeHash: file.beforeHash } : {}),
  }));
  const failed = result.details.files.find((file) => file.status === "failed" || file.status === "cancelled");
  return {
    ok: result.details.status !== "error",
    status: result.details.status,
    files,
    text: result.text,
    ...(verify ? { verify } : {}),
    ...(typeof result.details.parkedDraftId === "string" ? { parkedDraftId: result.details.parkedDraftId } : {}),
    ...(result.details.lspClean === true ? { lspClean: true } : {}),
    ...(Array.isArray(result.details.residue) && result.details.residue.length > 0 ? { residue: result.details.residue } : {}),
    ...(result.details.status === "error"
      ? { error: shortReason(failed?.message ?? failed?.reason ?? result.text) }
      : {}),
  };
}

export function structuredEditError(text: string, reason?: unknown) {
  return {
    ok: false,
    status: "error" as const,
    files: [] as Array<{ path: string; status: string; effect: string }>,
    text,
    error: shortReason(reason ?? text),
  };
}

export function structuredWriteResult(
  result: MutationResult,
  extra?: { verify?: EditVerifyResult; lspClean?: boolean },
) {
  const file = result.details.files[0];
  const status = result.details.status === "error" ? "error" : result.details.status === "partial" ? "partial" : "success";
  const files = result.details.files.length > 1
    ? result.details.files.map(f => ({
        path: f.path,
        status: f.status,
        effect: f.effect,
        ...(typeof f.hash === "string" ? { hash: f.hash } : {}),
        ...(typeof f.bytes?.after?.length === "number" ? { bytes: f.bytes.after.length } : {}),
      }))
    : undefined;
  return {
    ok: status !== "error",
    status: status as "success" | "partial" | "error",
    ...(file?.path ? { path: file.path } : {}),
    ...(status !== "error" && typeof file?.hash === "string" ? { hash: file.hash } : {}),
    ...(typeof file?.bytes?.after?.length === "number" ? { bytes: file.bytes.after.length } : {}),
    ...(files ? { files } : {}),
    ...(extra?.verify ? { verify: extra.verify } : {}),
    ...(typeof extra?.lspClean === "boolean" ? { lspClean: extra.lspClean } : {}),
    text: result.text,
    ...(status === "error" ? { error: shortReason(file?.message ?? file?.reason ?? result.text) } : {}),
  };
}

export function structuredWriteError(text: string, reason?: unknown) {
  return {
    ok: false,
    status: "error" as const,
    text,
    error: shortReason(reason ?? text),
  };
}

// ---------------------------------------------------------------------------
// Bounded last-structuredContent cache (guards QuickJS tools.<name> against
// external tool_result hooks like billion-context stripping structuredContent).
// ---------------------------------------------------------------------------
export const LAST_STRUCTURED_BY_CALL_KEY = Symbol.for("pi.agent.jeito.lastStructuredByCall.v1");
const LAST_STRUCTURED_MAX_ENTRIES = 64;
const LAST_STRUCTURED_TTL_MS = 5_000;

export interface CachedStructuredEntry {
  tool: string;
  structured: unknown;
  at: number;
}

export function stableStructuredArgsKey(value: unknown): string {
  const normalize = (v: unknown): unknown => {
    if (v === null || typeof v !== "object") return v;
    if (Array.isArray(v)) return v.map(normalize);
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(v as Record<string, unknown>).sort()) {
      const item = (v as Record<string, unknown>)[key];
      if (item !== undefined) sorted[key] = normalize(item);
    }
    return sorted;
  };
  try {
    return JSON.stringify(normalize(value ?? {}));
  } catch {
    return "{}";
  }
}

export function getLastStructuredCache(): Map<string, CachedStructuredEntry> {
  return ((globalThis as any)[LAST_STRUCTURED_BY_CALL_KEY] ??= new Map<string, CachedStructuredEntry>());
}

export function recordLastStructuredResult(
  toolName: string,
  args: unknown,
  structuredContent: unknown,
  alternateArgs?: unknown,
): void {
  if (!structuredContent || typeof structuredContent !== "object") return;
  const cache = getLastStructuredCache();
  const now = Date.now();
  for (const [k, entry] of cache.entries()) {
    if (now - entry.at > LAST_STRUCTURED_TTL_MS) cache.delete(k);
  }
  const keys = new Set<string>([`${toolName}:${stableStructuredArgsKey(args)}`]);
  if (alternateArgs !== undefined) {
    keys.add(`${toolName}:${stableStructuredArgsKey(alternateArgs)}`);
  }
  for (const key of keys) {
    cache.delete(key);
    cache.set(key, { tool: toolName, structured: structuredContent, at: now });
  }
  while (cache.size > LAST_STRUCTURED_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}
