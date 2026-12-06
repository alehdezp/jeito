import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { harnessEnvelope, nativeToolResult, referenceTokenCount } from "../core/harness-result.ts";
import { callPiNav, type PiNavCaller } from "../core/pi-nav-native.ts";
import { canonicalProjectPath, detectProjectRoot, isUnsafePreparationRoot } from "../core/project-root.ts";
import { rejectObsoleteNavigationParams, resolveNavigationScope, resultText } from "../core/navigation-clean.ts";
import { S } from "../core/schema.ts";
import { renderLsCall, renderLsResult } from "../core/tui-render.ts";
import { asToolCallValidationError, boundedInvalidToolCallResult, normalizedEnum, normalizedInteger, ToolCallValidationError, withToolCallNormalizations } from "../core/tool-call-contract.ts";
import { probeZeroVisibility, shouldProbeZero } from "../core/zero-visibility-probe.ts";
import { LS_OUTPUT_SCHEMA, recordLastStructuredResult, structuredLsError, structuredLsResult, validationIssue } from "../core/structured-output.ts";
import { readFile, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve as resolvePathLocal } from "node:path";
import { formatBytes } from "../core/scan-policy.ts";
import { normalizeLsArgs } from "../core/intent-normalizer.ts";
import { expandTilde } from "../core/path-resolve.ts";
import { extractMarkdownOperationalPreview } from "../core/markdown-frontmatter.ts";
import { canonicalNavigationPath, compileLaneCorpusPolicy } from "../core/navigation-corpus-policy.ts";
import { markRepoPulseShown, peekRepoPulseForSession } from "../core/frozen-project-map.ts";
import { resolveSeenSessionId } from "../core/session-seen-ledger.ts";
import { primeSubfolderConventions } from "../core/subfolder-conventions.ts";

const LS_SOFT_LIMIT_SYM = Symbol.for("jeito.ls.softLimit.v1");
export const lsParams = S.object({
  path: S.string("Directory to list; defaults to the working directory."),
  cwd: S.string("Optional working directory (alias for path, or base for relative path)."),
  view: S.string("list (flat children) or tree (hierarchy with depth). Defaults to list."),
  depth: S.number("Tree only, 1-8, default 2."),
  glob: S.string("One naming slice to narrow the listing."),
  visibility: S.string("project (default, respects ignore rules) or all. A project-scoped zero can be filter-caused — confirm with all when absence matters."),
  sort: S.string("mtime (list default) or path (tree default)."),
  budget: S.number("Cap on output size (increase if truncated)."),
}, []);

const LS_CODEMODE_DEFAULT_BUDGET = 20_000;
const LS_CODEMODE_MAX_ENTRIES = 2_000;
const LS_CODEMODE_REPLY_TOKENS = 32_000;

export function registerLsTool(
  pi: ExtensionAPI,
  options: { callNative?: PiNavCaller; isCodemodeCall?: (toolCallId: string) => boolean } = {},
): void {
  const callNative = options.callNative ?? callPiNav;
  pi.registerTool({
    name: "ls",
    label: "ls",
    renderShell: "self",
    renderCall: renderLsCall,
    renderResult: renderLsResult,
    description: "See what's in a folder — ls, plus tree for the hierarchy. Use it to orient before searching, or to see a folder's shape. Returns names, types, and sizes, never contents. Large list views are condensed by default to the first 50 entries — narrow with glob or use find for the rest. A complete zero under project ignore rules triggers one automatic all-visibility probe, so an ignored folder is reported instead of silently emptied. Example: ls({path:'src/tools', view:'list'}).",
    parameters: lsParams,
    outputSchema: LS_OUTPUT_SCHEMA as any,
    prepareArguments(args: unknown) {
      const norm = normalizeLsArgs(args) as any;
      if (norm && typeof norm === "object" && !Array.isArray(norm) && "maxEntries" in norm) {
        const softLimit = norm.maxEntries;
        delete norm.maxEntries;
        Object.defineProperty(norm, LS_SOFT_LIMIT_SYM, { value: softLimit, enumerable: false, configurable: true });
      }
      return norm;
    },
    async execute(toolCallId, rawParams: any, signal, _onUpdate, ctx) {
      const ctxCallId = typeof (ctx as any)?.toolCallId === "string" ? (ctx as any).toolCallId : undefined;
      const inCodemode = Boolean(options.isCodemodeCall?.(toolCallId) || (ctxCallId && options.isCodemodeCall?.(ctxCallId)));
      const stashedLimit = rawParams && typeof rawParams === "object" ? (rawParams as any)[LS_SOFT_LIMIT_SYM] : undefined;
      const mergedRaw = stashedLimit !== undefined && rawParams && typeof rawParams === "object" && !("maxEntries" in rawParams) && !("limit" in rawParams)
        ? { ...rawParams, maxEntries: stashedLimit }
        : rawParams;
      let params: any;
      const normalizations: string[] = [];
      let request: any;
      try {
        params = normalizeLsArgs(mergedRaw);
        rejectObsoleteNavigationParams("ls", params, ["path", "cwd", "view", "depth", "glob", "visibility", "sort", "budget", "maxEntries"]);
        if (params.path !== undefined && typeof params.path !== "string") throw new ToolCallValidationError("ls path must be a single directory string.", { received: params.path, guidance: ["Use one directory path per ls call."] });
        if (params.cwd !== undefined && typeof params.cwd !== "string") throw new ToolCallValidationError("ls cwd must be a directory string.", { received: params.cwd });
        const view = normalizedEnum(params.view ?? "list", "ls view", ["list", "tree"], normalizations);
        // DF-12: forgive depth when view is "list" (or omitted) instead of failing with INVALID CALL.
        const depth = view === "tree" ? normalizedInteger(params.depth, "ls depth", 2, 1, 8, normalizations) : undefined;
        const visibility = normalizedEnum(params.visibility ?? "project", "ls visibility", ["project", "all"], normalizations);
        const sort = normalizedEnum(params.sort ?? (view === "tree" ? "path" : "mtime"), "ls sort", ["mtime", "path"], normalizations);
        const budget = params.budget === undefined ? undefined : normalizedInteger(params.budget, "ls budget", 1, 1, 1_000_000, normalizations);
        const maxEntries = params.maxEntries === undefined ? undefined : normalizedInteger(params.maxEntries, "ls limit", 50, 1, 2_000, normalizations);
        request = { ...params, view, depth, visibility, sort, budget, maxEntries };
      } catch (error) {
        const invalid = boundedInvalidToolCallResult("ls", asToolCallValidationError(error, { accepted: ["{path:'src', view:'list'}", "{path:'src', view:'tree', depth:3}"], received: params }));
        return { ...invalid, structuredContent: structuredLsError(validationIssue(invalid)) };
      }
      const effectiveCwd = typeof request.cwd === "string" && request.cwd.trim()
        ? resolvePathLocal(ctx.cwd, expandTilde(request.cwd.trim()))
        : ctx.cwd;
      const expandedLsPath = typeof request.path === "string" ? expandTilde(request.path) : undefined;
      const resolved = await resolveNavigationScope(effectiveCwd, expandedLsPath);
      if (!resolved.ok) return referenceTokenCount(resolved.text) <= 4_000 ? { ...resultText(resolved.text, resolved.envelope), structuredContent: structuredLsError(resolved.envelope?.summary ?? resolved.text) } : withheldListingReply("Scope resolution failed; its diagnostic is too large to display. Use a shorter explicit path.");
      if (resolved.isFile) {
        const name = basename(resolved.scope);
        const rel = relative(effectiveCwd, resolved.scope).replace(/\\/g, "/") || name;
        const fileRoot = detectProjectRoot(resolved.scope).root;
        try {
          const snapshot = compileLaneCorpusPolicy(fileRoot, undefined, "code", { allowDisabledCode: true });
          const candidates = [
            canonicalNavigationPath(resolved.scope),
            resolvePathLocal(canonicalNavigationPath(dirname(resolved.scope)), name),
          ];
          const isExcluded = candidates.some(cand => {
            const relFromRoot = relative(snapshot.root, cand).replace(/\\/g, "/");
            if (!relFromRoot || relFromRoot === ".." || relFromRoot.startsWith("../") || isAbsolute(relFromRoot)) return false;
            return snapshot.policy.excludedPrefixes.some(prefix => relFromRoot === prefix || relFromRoot.startsWith(`${prefix}/`));
          });
          if (isExcluded) {
            const reason = `Path '${rel}' is excluded by .pi-navigation.json scope.exclude.`;
            return {
              ...withToolCallNormalizations(resultText(`Refused: ${reason}`, harnessEnvelope({ status: "error", summary: reason, next_actions: [], artifacts: [] })), normalizations),
              structuredContent: structuredLsError(reason),
              isError: true,
            };
          }
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          return {
            ...withToolCallNormalizations(resultText(`ERROR: directory listing failed.\nReason: ${reason}`, harnessEnvelope({ status: "error", summary: reason, next_actions: [], artifacts: [] })), normalizations),
            structuredContent: structuredLsError(reason),
            isError: true,
          };
        }
        const fileStat = await stat(resolved.scope);
        let lineLabel = "";
        if (fileStat.size <= 256 * 1024) {
          try {
            const buf = await readFile(resolved.scope);
            const probeLen = Math.min(buf.length, 4096);
            let binary = false;
            for (let i = 0; i < probeLen; i++) if (buf[i] === 0) { binary = true; break; }
            if (!binary) {
              let lines = buf.length === 0 ? 0 : 1;
              for (let i = 0; i < buf.length; i++) if (buf[i] === 10) lines++;
              if (buf.length > 0 && buf[buf.length - 1] === 10) lines--;
              lineLabel = `${lines}L · `;
            }
          } catch {}
        }
        const text = `${rel}  file · ${lineLabel}${formatBytes(fileStat.size)}`;
        return {
          ...withToolCallNormalizations(resultText(text, harnessEnvelope({ status: "success", summary: "Single file stat returned.", next_actions: [], artifacts: [] })), normalizations),
          structuredContent: { ok: true, status: "success" as const, complete: true, entries: [rel], items: [{ path: rel, type: "file" as const, size: fileStat.size }] },
        };
      }
      const detectedRoot = detectProjectRoot(resolved.scope).root;
      const root = isUnsafePreparationRoot(detectedRoot) && !isUnsafePreparationRoot(resolved.scope)
        ? resolved.scope
        : detectedRoot;
      try {
        const replyTokenCap = inCodemode ? LS_CODEMODE_REPLY_TOKENS : 4_000;
        const retryBudget = inCodemode ? 8_000 : 875;
        const nativeArgs = compact({
          path: canonicalProjectPath(resolved.scope),
          view: request.view,
          depth: request.depth,
          glob: request.glob,
          visibility: request.visibility,
          sort: request.sort,
          budget: request.budget ?? (inCodemode ? LS_CODEMODE_DEFAULT_BUDGET : undefined),
        });
        let zeroProbe: Awaited<ReturnType<typeof probeZeroVisibility>> | undefined;
        const pulseCandidate = !options.callNative && !inCodemode
          ? peekRepoPulseForSession(resolveSeenSessionId(ctx), effectiveCwd, { scopeDir: resolved.scope })
          : undefined;
        for (let attempt = 0; attempt < 2; attempt++) {
          const output = await callNative({ root, operation: "pi_nav_ls", args: { ...nativeArgs }, timeoutMs: 20_000, signal });
          const completeness = output.structured.completeness;
          let complete = completeness.complete !== false;
          const returned = Number(completeness.returned ?? 0);
          let text = request.visibility === "project" ? output.text.replace("— live filesystem, complete", "— live filesystem, complete under project ignore rules") : output.text;
          let condensedDiagnostic: string | undefined;
          let mdPreviews: Map<string, string> | undefined;
          let softLimitApplied = false;
          const effectiveCap = request.maxEntries !== undefined ? Math.min(LS_INLINE_ENTRY_CAP, request.maxEntries) : LS_INLINE_ENTRY_CAP;
          if (request.view === "list") {
            const condensed = condenseListEntries(text, effectiveCap);
            if (condensed) {
              text = condensed.text;
              condensedDiagnostic = `ls_condensed=shown_${condensed.shown}_of_${condensed.total}`;
              if (request.maxEntries !== undefined && condensed.total > request.maxEntries) {
                complete = false;
                softLimitApplied = true;
              }
            }
            mdPreviews = collectListMarkdownPreviews(resolved.scope, output.structured);
            if (mdPreviews.size > 0) {
              text = annotateListMarkdownPreviews(text, mdPreviews);
            }
          } else if (request.maxEntries !== undefined) {
            const rawEntries = Array.isArray(output.structured?.data?.entries) ? output.structured.data.entries : [];
            if (rawEntries.length > request.maxEntries) {
              complete = false;
              softLimitApplied = true;
              text = `${text}\n\n… capped to limit=${request.maxEntries} of ${rawEntries.length} entries (partial; absence not established).`;
            }
          }
          let escalationText = "";
          let escalationDiagnostic: string | undefined;
          if (shouldProbeZero({ returned, complete, visibility: request.visibility })) {
            // Output fitting must not multiply automatic all-visibility probes.
            zeroProbe ??= await probeZeroVisibility({ callNative, root, operation: "pi_nav_ls", args: { ...nativeArgs }, timeoutMs: 20_000, signal });
            escalationText = zeroProbe.text;
            escalationDiagnostic = zeroProbe.diagnostic;
          }
          const structuredForDetails = inCodemode && Array.isArray(output.structured?.data?.entries) && output.structured.data.entries.length > 200
            ? {
              ...output.structured,
              data: {
                ...output.structured.data,
                entries: output.structured.data.entries.slice(0, LS_CODEMODE_MAX_ENTRIES).map((e: any) => (
                  typeof e === "string" ? e : { path: e?.path, kind: e?.kind, ...(typeof e?.size === "number" ? { size: e.size } : {}) }
                )),
              },
            }
            : output.structured;
          const pulsePrefix = pulseCandidate ? `${pulseCandidate.info.text}\n` : "";
          let conventionSuffix = "";
          if (!inCodemode && !options.callNative) {
            try {
              const primed = await primeSubfolderConventions({
                sessionId: resolveSeenSessionId(ctx),
                cwd: effectiveCwd,
                targetPath: resolved.scope,
                projectRoot: root,
                signal,
              });
              if (primed?.text) conventionSuffix = `\n\n${primed.text}`;
            } catch {}
          }
          const renderedBody = `${pulsePrefix}${text}${escalationText}${conventionSuffix}`;
          const response = withToolCallNormalizations(nativeToolResult(renderedBody, structuredForDetails, harnessEnvelope({
            status: complete ? "success" : "warning",
            summary: complete ? "Directory shape completed." : (softLimitApplied ? `Directory shape capped to limit=${request.maxEntries} (honest partial result).` : "Directory shape returned an honest partial result."),
            next_actions: [], artifacts: [],
            diagnostics: [...(output.structured.diagnostics ?? []), ...(condensedDiagnostic ? [condensedDiagnostic] : []), ...(escalationDiagnostic ? [escalationDiagnostic] : [])],
          })), normalizations);
          if (referenceTokenCount(response.content[0].text) <= replyTokenCap) {
            if (pulseCandidate) markRepoPulseShown(pulseCandidate.key);
            const structuredCap = request.maxEntries !== undefined
              ? request.maxEntries
              : (inCodemode ? LS_CODEMODE_MAX_ENTRIES : undefined);
            const structuredContent = response.details?.envelope?.status === "error"
              ? structuredLsError(response.content[0].text)
              : structuredLsResult(output.structured, complete, structuredCap);
            if (mdPreviews && mdPreviews.size > 0 && Array.isArray(structuredContent.items)) {
              for (const item of structuredContent.items) {
                if (item.type !== "file") continue;
                const hit = mdPreviews.get(item.path) ?? mdPreviews.get(basename(item.path));
                if (hit) item.purpose = hit;
              }
            }
            recordLastStructuredResult("ls", rawParams, structuredContent, params);
            return { ...response, structuredContent };
          }
          if (Number(nativeArgs.budget ?? 24_000) <= retryBudget) break;
          // Reuse native whole-subtree/entry fitting, never cut tree text.
          // Its bytes/4 allowance leaves wrapper room; recount the final reply.
          nativeArgs.budget = retryBudget;
        }
        return withheldListingReply(`The complete reply cannot fit ${replyTokenCap.toLocaleString("en-US")} reference tokens, even after bounded native fitting. Narrow with a child directory or glob; no absence claim is made.`);
      } catch (error) {
        return {
          ...resultText(
            referenceTokenCount(String(error instanceof Error ? error.message : error)) <= 3_800
              ? `ERROR: directory listing failed.\nReason: ${error instanceof Error ? error.message : String(error)}\nNo command, PATH, build, or filesystem fallback was used.`
              : "ERROR: directory listing failed. The backend diagnostic exceeds the reply budget and is withheld. No fallback or absence claim was made.",
            harnessEnvelope({ status: "error", summary: "Directory listing failed; no fallback used.", next_actions: ["Use navigation-debug if this failure is unexpected."], artifacts: [] }),
          ),
          structuredContent: structuredLsError(error),
        };
      }
    },
  });
}

function withheldListingReply(reason: string) {
  return {
    ...resultText(`Directory listing reply withheld. ${reason}`, harnessEnvelope({ status: "warning", summary: "Directory listing reply withheld; no candidate or absence claim.", next_actions: [], artifacts: [] })),
    structuredContent: structuredLsError(reason),
  };
}

function compact(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}

// Bulk discovery of a huge flat folder belongs in glob/find queries, not one
// inline dump. Header and the first N entry lines stay verbatim (native signal
// preserved); list view only — tree groups are hierarchy-bearing and
// token-budgeted by the backend already.
export const LS_INLINE_ENTRY_CAP = 50;

export function condenseListEntries(text: string, cap: number): { text: string; shown: number; total: number } | undefined {
  const lines = text.split("\n");
  const countsIndex = lines.findIndex(line => /^# \d+ files,/.test(line));
  if (countsIndex < 0) return undefined;
  let entryStart = countsIndex + 1;
  while (entryStart < lines.length && lines[entryStart] === "") entryStart += 1;
  let entryEnd = entryStart;
  while (entryEnd < lines.length && lines[entryEnd] !== "" && !lines[entryEnd].startsWith("… ")) entryEnd += 1;
  const entryLines = lines.slice(entryStart, entryEnd);
  if (entryLines.length <= cap) return undefined;
  const tail = entryEnd < lines.length ? ["", ...lines.slice(entryEnd)] : [];
  const condensedText = [
    ...lines.slice(0, entryStart),
    ...entryLines.slice(0, cap),
    "",
    `… ${entryLines.length - cap} more entries omitted by default condensation (cap ${cap}) — narrow with glob, target names with find, or raise budget.`,
    ...tail,
  ].join("\n");
  return { text: condensedText, shown: cap, total: entryLines.length };
}


const LS_MD_PREVIEW_MAX_FILES = 30;

function collectListMarkdownPreviews(scopeDir: string, nativeStructured: any): Map<string, string> {
  const out = new Map<string, string>();
  const rawEntries = Array.isArray(nativeStructured?.data?.entries) ? nativeStructured.data.entries : [];
  const mdEntries: string[] = [];
  for (const entry of rawEntries) {
    const p = typeof entry === "string" ? entry : typeof entry?.path === "string" ? entry.path : "";
    const isDir = typeof entry === "string"
      ? entry.endsWith("/")
      : entry?.kind === "directory" || entry?.kind === "dir" || entry?.type === "directory" || p.endsWith("/");
    if (!p || isDir || !/\.mdx?$/i.test(p)) continue;
    mdEntries.push(p);
  }
  if (mdEntries.length === 0 || mdEntries.length > LS_MD_PREVIEW_MAX_FILES) return out;
  for (const rel of mdEntries) {
    const absPath = resolvePathLocal(scopeDir, rel);
    const preview = extractMarkdownOperationalPreview(absPath, 80);
    if (preview) {
      out.set(rel, preview);
      const base = basename(rel);
      if (!out.has(base)) out.set(base, preview);
    }
  }
  return out;
}

function annotateListMarkdownPreviews(text: string, previews: Map<string, string>): string {
  if (previews.size === 0) return text;
  const lines = text.split("\n");
  const countsIndex = lines.findIndex(line => /^# \d+ files,/.test(line));
  if (countsIndex < 0) return text;
  for (let i = countsIndex + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line || line.startsWith("… ") || line.startsWith("#")) continue;
    const m = /^(\S+\.mdx?)(\s+.*)$/i.exec(line);
    if (!m) continue;
    const preview = previews.get(m[1]!) ?? previews.get(basename(m[1]!));
    if (preview) {
      lines[i] = `${line} — ${preview}`;
    }
  }
  return lines.join("\n");
}
export const __lsInternals = { condenseListEntries, LS_INLINE_ENTRY_CAP };
