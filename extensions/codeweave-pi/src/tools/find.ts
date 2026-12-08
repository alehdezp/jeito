import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { harnessEnvelope, nativeToolResult, referenceTokenCount } from "../core/harness-result.ts";
import { callPiNav, graphQueryWithPiNav, graphSyncWithPiNav, isSafeGraphSyncRoot, type PiNavCaller } from "../core/pi-nav-native.ts";
import { CODE_EDGE_EXTS, isTestLikePath } from "../core/edges-footer.ts";
import { canonicalProjectPath, detectProjectRoot, isUnsafePreparationRoot } from "../core/project-root.ts";
import { rejectObsoleteNavigationParams, resolveNavigationScope, resultText } from "../core/navigation-clean.ts";
import { renderFindCall, renderFindResult } from "../core/tui-render.ts";
import { S } from "../core/schema.ts";
import { asToolCallValidationError, boundedInvalidToolCallResult, normalizedEnum, normalizedInteger, ToolCallValidationError, withToolCallNormalizations } from "../core/tool-call-contract.ts";
import { FIND_OUTPUT_SCHEMA, structuredFindError, structuredFindResult, validationIssue } from "../core/structured-output.ts";
import { probeZeroVisibility, shouldProbeZero } from "../core/zero-visibility-probe.ts";
import { normalizeFindArgs } from "../core/intent-normalizer.ts";
import { expandTilde } from "../core/path-resolve.ts";
import { resolveToolCwd } from "../core/path-resolve.ts";
import { resolveSeenSessionId } from "../core/session-seen-ledger.ts";
import { formatBytes } from "../core/scan-policy.ts";
import { primeSubfolderConventions } from "../core/subfolder-conventions.ts";

const FIND_SOFT_LIMIT_SYM = Symbol.for("jeito.find.softLimit.v1");

export const findParams = S.object({
  pattern: S.string("A name fragment or glob — README.md, *.ts, src/**/*.ts, or **/*.{ts,tsx}. A plain word is a name prefix; a dotted name is an exact basename; a slash shapes an exact path; glob characters become a pattern."),
  patterns: S.array(S.string(), "A small batch of independent patterns instead of pattern; each reports its own matches and zeros."),
  scope: S.string("Directory to search under, or a path that picks the subproject. Defaults to the working directory."),
  cwd: S.string("Optional working directory (alias for scope, or base for relative scope)."),
  type: S.string("Entry type: any, file, or directory. Defaults to any — filter early rather than after."),
  visibility: S.string("project (default, respects ignore rules) or all. A project-scoped zero can be filter-caused — confirm with all when absence matters."),
  sort: S.string("path for a stable hierarchy view, mtime for what changed recently. Defaults to mtime."),
  budget: S.number("Cap on output size (increase if truncated)."),
}, []);

const FIND_CODEMODE_DEFAULT_BUDGET = 40_000;
const FIND_CODEMODE_MAX_ENTRIES = 2_000;
const FIND_CODEMODE_REPLY_TOKENS = 48_000;

export function registerFindTool(
  pi: ExtensionAPI,
  options: { callNative?: PiNavCaller; isCodemodeCall?: (toolCallId: string) => boolean } = {},
): void {
  const callNative = options.callNative ?? callPiNav;
  pi.registerTool({
    name: "find",
    label: "find",
    renderShell: "self",
    renderCall: renderFindCall,
    renderResult: renderFindResult,
    description: "Find files and folders by name or glob — find(1) for the project. Use it when you know part of a path but not where it lives. Returns paths with size hints, never contents. A complete zero under project ignore rules triggers one automatic all-visibility probe, so ignored matches are reported instead of silently emptied. Example: find({pattern:'src/tools/*.ts', scope:'extensions/codeweave-pi', type:'file'}).",
    parameters: findParams,
    outputSchema: FIND_OUTPUT_SCHEMA as any,
    prepareArguments(args: unknown) {
      const norm = normalizeFindArgs(args) as any;
      if (norm && typeof norm === "object" && !Array.isArray(norm) && "maxEntries" in norm) {
        const softLimit = norm.maxEntries;
        delete norm.maxEntries;
        Object.defineProperty(norm, FIND_SOFT_LIMIT_SYM, { value: softLimit, enumerable: false, configurable: true });
      }
      return norm;
    },
    async execute(toolCallId, rawParams: any, signal, _onUpdate, ctx) {
      const ctxCallId = typeof (ctx as any)?.toolCallId === "string" ? (ctx as any).toolCallId : undefined;
      const inCodemode = Boolean(options.isCodemodeCall?.(toolCallId) || (ctxCallId && options.isCodemodeCall?.(ctxCallId)));
      const stashedLimit = rawParams && typeof rawParams === "object" ? (rawParams as any)[FIND_SOFT_LIMIT_SYM] : undefined;
      const mergedRaw = stashedLimit !== undefined && rawParams && typeof rawParams === "object" && !("maxEntries" in rawParams) && !("limit" in rawParams)
        ? { ...rawParams, maxEntries: stashedLimit }
        : rawParams;
      let params: any;
      const normalizations: string[] = [];
      let request: any;
      try {
        params = normalizeFindArgs(mergedRaw);
        rejectObsoleteNavigationParams("find", params, ["pattern", "patterns", "scope", "cwd", "type", "visibility", "sort", "budget", "maxEntries"]);
        const pattern = typeof params.pattern === "string" ? params.pattern.trim() : "";
        const patterns = Array.isArray(params.patterns) ? params.patterns.map((item: unknown) => typeof item === "string" ? item.trim() : "") : undefined;
        if (pattern && patterns?.length) throw new ToolCallValidationError("find requires exactly one of pattern or non-empty patterns.", { received: { pattern: params.pattern, patterns: params.patterns } });
        if (patterns?.some((item: string) => !item)) throw new ToolCallValidationError("find patterns must contain only non-empty strings.", { received: params.patterns });
        const effectivePattern = !pattern && !patterns?.length ? "*" : (pattern || undefined);
        const defaultBareLimit = !pattern && !patterns?.length && params.maxEntries === undefined && !inCodemode ? 50 : undefined;
        const type = normalizedEnum(params.type ?? "any", "find type", ["any", "file", "directory"], normalizations);
        const visibility = normalizedEnum(params.visibility ?? "project", "find visibility", ["project", "all"], normalizations);
        const sort = normalizedEnum(params.sort ?? "mtime", "find sort", ["mtime", "path"], normalizations);
        const budget = params.budget === undefined ? undefined : normalizedInteger(params.budget, "find budget", 1, 1, 1_000_000, normalizations);
        const maxEntries = params.maxEntries === undefined ? defaultBareLimit : normalizedInteger(params.maxEntries, "find limit", 50, 1, 2_000, normalizations);
        request = { ...params, pattern: effectivePattern, patterns, type, visibility, sort, budget, maxEntries };
      } catch (error) {
        const invalid = boundedInvalidToolCallResult("find", asToolCallValidationError(error, { accepted: ["{pattern:'README.md', scope:'.'}", "{patterns:['*.test.mjs','docs/**/*.md'], scope:'.'}"], guidance: ["Supply pattern or patterns, never both."], received: params }));
        return { ...invalid, structuredContent: structuredFindError(validationIssue(invalid)) };
      }
      const effectiveCwd = typeof request.cwd === "string" && request.cwd.trim()
        ? resolveToolCwd(ctx.cwd, request.cwd.trim(), ctx).effectiveCwd
        : ctx.cwd;
      const expandedFindScope = typeof request.scope === "string" ? expandTilde(request.scope) : undefined;
      const resolved = await resolveNavigationScope(effectiveCwd, expandedFindScope);
      if (!resolved.ok) return referenceTokenCount(resolved.text) <= 4_000 ? { ...resultText(resolved.text, resolved.envelope), structuredContent: structuredFindError(resolved.envelope?.summary ?? resolved.text) } : withheldDiscoveryReply("Scope resolution failed; its diagnostic is too large to display. Use a shorter explicit scope.");
      if (resolved.isFile) {
        const invalid = boundedInvalidToolCallResult("find", new ToolCallValidationError("find scope must be a directory.", { received: params.scope, guidance: ["Use read directly when the file path is already known."] }));
        return { ...invalid, structuredContent: structuredFindError(validationIssue(invalid)) };
      }
      if (isUnsafePreparationRoot(resolved.scope)) {
        const msg = `Refused unbounded find scan on broad system/home directory (${resolved.scope}). Pass an explicit project or subdirectory scope.`;
        return { ...resultText(msg, harnessEnvelope({ status: "error", summary: msg, next_actions: ["Pass scope:'<subdir>' to search a specific folder."], artifacts: [] })), structuredContent: structuredFindError(msg) };
      }
      const detectedRoot = detectProjectRoot(resolved.scope).root;
      const root = isUnsafePreparationRoot(detectedRoot) && !isUnsafePreparationRoot(resolved.scope)
        ? resolved.scope
        : detectedRoot;
      try {
        const replyTokenCap = inCodemode ? FIND_CODEMODE_REPLY_TOKENS : 4_000;
        const retryBudget = inCodemode ? 8_000 : 875;
        const nativeArgs = compact({
          pattern: request.pattern,
          patterns: request.patterns,
          scope: canonicalProjectPath(resolved.scope),
          type: request.type,
          visibility: request.visibility,
          sort: request.sort,
          budget: request.budget ?? (inCodemode ? FIND_CODEMODE_DEFAULT_BUDGET : 3_000),
        });
        let zeroProbe: Awaited<ReturnType<typeof probeZeroVisibility>> | undefined;
        for (let attempt = 0; attempt < 2; attempt++) {
          let output = await callNative({ root, operation: "pi_nav_files", args: { ...nativeArgs }, timeoutMs: 20_000, signal });
          let candidateCapProjectRescueNote = "";
          if (
            request.visibility === "all"
            && Number(output.structured?.completeness?.returned ?? 0) === 0
            && output.structured?.completeness?.complete === false
            && String(output.structured?.completeness?.reason ?? "") === "candidate_cap"
          ) {
            const allRequestedPatterns = [
              ...(typeof request.pattern === "string" ? [request.pattern] : []),
              ...(Array.isArray(request.patterns) ? request.patterns : []),
            ];
            const targetsIgnoredTree = allRequestedPatterns.some((p) =>
              /(?:^|\/|\*)(?:node_modules|\.git|target|\.runtime|vendor)(?:\/|\*|$)/i.test(String(p)),
            );
            if (!targetsIgnoredTree) {
              try {
                const rescued = await callNative({
                  root,
                  operation: "pi_nav_files",
                  args: { ...nativeArgs, visibility: "project" },
                  timeoutMs: 20_000,
                  signal,
                });
                const rescuedReturned = Number(rescued.structured?.completeness?.returned ?? 0);
                if (rescuedReturned > 0) {
                  output = rescued;
                  candidateCapProjectRescueNote = `\n\nNote: unfiltered visibility:'all' hit candidate_cap inside ignored dependency trees; showing ${rescuedReturned} project-visible match(es).`;
                }
              } catch {}
            }
          }
          // The backend owns complete entry units. A single bounded rescan
          // reuses its fitter rather than parsing or clipping a rendered list.
          let text = request.visibility === "project" ? output.text.replace("— complete", "— complete under project ignore rules") : output.text;
          text = clarifyGitOnlyExclusion(text, resolved.scope);
          let relScopePrefix = "";
          if (typeof request.scope === "string" && request.scope.trim() && request.scope.trim() !== ".") {
            const relScope = relative(effectiveCwd, resolved.scope).replace(/\\/g, "/").replace(/\/+$/, "") || request.scope.trim().replace(/\/+$/, "");
            if (relScope && relScope !== "." && !text.includes(`Scope: ${relScope}/`)) {
              const nlIdx = text.indexOf("\n");
              text = nlIdx >= 0
                ? `${text.slice(0, nlIdx)}\nScope: ${relScope}/${text.slice(nlIdx)}`
                : `${text}\nScope: ${relScope}/`;
            }
            if (relScope && relScope !== "." && !relScope.startsWith("..")) {
              relScopePrefix = relScope;
            }
          }
          // Opus M4: Rewrite scope-stripped entry paths in `find({ scope })` to repo/cwd-relative paths
          // (e.g. `frontend/src/workbench/OptionSwitcher.tsx`, NOT bare `OptionSwitcher.tsx`) so any path
          // returned by `find` can be passed verbatim to `read`/`refs`/`edit` without doubling the scope!
          if (relScopePrefix) {
            text = text
              .split("\n")
              .map(line => {
                const trimmed = line.trim();
                if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("Filter:") || trimmed.startsWith("Scope:") || trimmed.startsWith("…")) {
                  return line;
                }
                const m = /^(\S+)(\s{2,}.*)$/.exec(line);
                if (!m) return line;
                const entryTok = m[1]!;
                const rest = m[2]!;
                if (entryTok === relScopePrefix || entryTok.startsWith(`${relScopePrefix}/`) || entryTok.startsWith("/")) {
                  return line;
                }
                return `${relScopePrefix}/${entryTok}${rest}`;
              })
              .join("\n");
          }
          const completeness = output.structured.completeness;
          let complete = completeness.complete !== false;
          const returned = Number(completeness.returned ?? 0);
          const rawEntriesAll = Array.isArray(output.structured?.data?.entries) ? output.structured.data.entries : [];
          // Annotate file rows with concrete `(NL · XKB)` size hints (bounded to <=100 visible file entries so latency stays <5ms)
          if (rawEntriesAll.length > 0 && rawEntriesAll.length <= 200) {
            const hintByPath = new Map<string, string>();
            let counted = 0;
            for (const ent of rawEntriesAll) {
              if (counted >= 100) break;
              const rawP = typeof ent === "string" ? ent : String(ent?.path ?? "");
              const kind = typeof ent === "object" && ent ? String(ent.kind ?? "") : "";
              if (!rawP || kind === "directory") continue;
              try {
                const absFromRoot = resolve(root, rawP);
                const absFromScope = resolve(resolved.scope, rawP);
                const absP = existsSync(absFromRoot) ? absFromRoot : absFromScope;
                const st = statSync(absP);
                if (!st.isFile()) continue;
                counted++;
                const sizeLabel = formatBytes(st.size);
                const relFromScope = relative(resolved.scope, absP).replace(/\\/g, "/");
                const relFromCwd = relative(effectiveCwd, absP).replace(/\\/g, "/");
                const setHint = (hint: string) => {
                  hintByPath.set(rawP, hint);
                  if (relFromScope && !relFromScope.startsWith("..")) hintByPath.set(relFromScope, hint);
                  if (relFromCwd && !relFromCwd.startsWith("..")) hintByPath.set(relFromCwd, hint);
                };
                if (st.size <= 512 * 1024) {
                  const buf = readFileSync(absP);
                  let isBin = false;
                  const probeLen = Math.min(buf.length, 1024);
                  for (let i = 0; i < probeLen; i++) {
                    if (buf[i] === 0) { isBin = true; break; }
                  }
                  if (!isBin) {
                    let nl = 0;
                    for (let i = 0; i < buf.length; i++) if (buf[i] === 10) nl++;
                    const lineCount = buf.length === 0 ? 0 : (buf[buf.length - 1] === 10 ? nl : nl + 1);
                    setHint(`(${lineCount}L · ${sizeLabel})`);
                    continue;
                  }
                }
                setHint(`(${sizeLabel})`);
              } catch {}
            }
            if (hintByPath.size > 0) {
              text = text
                .split("\n")
                .map(line => {
                  const trimmed = line.trim();
                  if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("Filter:") || trimmed.startsWith("Scope:") || trimmed.startsWith("…")) return line;
                  const pathToken = line.split(/\s{2,}/, 1)[0]?.trim() ?? "";
                  const hint = hintByPath.get(pathToken);
                  return hint && !line.includes(hint) ? `${line}  ${hint}` : line;
                })
                .join("\n");
            }
          }
          let softLimitNote = "";
          if (request.maxEntries !== undefined && rawEntriesAll.length > request.maxEntries) {
            complete = false;
            const lines = text.split("\n");
            const keptLines: string[] = [];
            let entryCount = 0;
            for (const line of lines) {
              if (!line || line.startsWith("#") || line.startsWith("Filter:") || line.startsWith("Scope:") || line.startsWith("…")) {
                keptLines.push(line);
              } else if (entryCount < request.maxEntries) {
                keptLines.push(line);
                entryCount++;
              }
            }
            text = keptLines.join("\n").replace(/— complete(?: under project ignore rules)?/, `— partial (capped to limit=${request.maxEntries} of ${rawEntriesAll.length})`);
            softLimitNote = `\n\n… ${rawEntriesAll.length - request.maxEntries} more entries omitted by limit=${request.maxEntries} (partial; absence not established).`;
          }
          let escalationText = "";
          let escalationDiagnostic: string | undefined;
          if (shouldProbeZero({ returned, complete, visibility: request.visibility })) {
            zeroProbe ??= await probeZeroVisibility({ callNative, root, operation: "pi_nav_files", args: { ...nativeArgs }, timeoutMs: 20_000, signal });
            escalationText = zeroProbe.text;
            escalationDiagnostic = zeroProbe.diagnostic;
          }
          const interpretation = returned === 0 && complete
            ? (escalationText ? "" : `\n\n0 matches (visibility=${String(request.visibility)}; not an exact path-existence check).`)
            : !complete && !softLimitNote ? `\n\nPartial discovery (${String(completeness.reason ?? "unknown")}); absence not established.` : candidateCapProjectRescueNote;
          // Precision Blast-Radius Hub Cue on focused file finds in multi-file repos (>20 files):
          // 0 cues on leaf files, directories, broad sweeps (>15 hits), or <=20-file repos.
          let hubCueText = "";
          if (!options.callNative && complete && returned >= 1 && returned <= 15 && request.type !== "directory" && !signal?.aborted) {
            try {
              const canonRoot = canonicalProjectPath(root);
              const canonScope = canonicalProjectPath(resolved.scope);
              const rawEntries = Array.isArray(output.structured?.data?.entries) ? output.structured.data.entries : [];
              const codeCandidates: string[] = [];
              for (const ent of rawEntries) {
                const rawPath = typeof ent === "string" ? ent : String(ent?.path ?? "");
                if (!rawPath || (typeof ent === "object" && ent?.kind === "directory")) continue;
                if (!CODE_EDGE_EXTS.has(extname(rawPath).toLowerCase()) || isTestLikePath(rawPath)) continue;
                const relFromRoot = relative(canonRoot, resolve(canonScope, rawPath)).replace(/\\/g, "/");
                if (relFromRoot && !relFromRoot.startsWith("..") && !codeCandidates.includes(relFromRoot)) {
                  codeCandidates.push(relFromRoot);
                }
                if (codeCandidates.length >= 2) break;
              }
              let repoFiles = 0;
              if (codeCandidates.length > 0 && isSafeGraphSyncRoot(canonRoot)) {
                const st = await graphSyncWithPiNav({ root: canonRoot, statusOnly: true, timeoutMs: 80, signal, callNative }).catch(() => undefined);
                repoFiles = st && "files" in st && typeof st.files === "number" ? st.files : 0;
                if (repoFiles === 0 && !signal?.aborted) {
                  const synced = await graphSyncWithPiNav({ root: canonRoot, timeoutMs: 1_500, signal, callNative }).catch(() => undefined);
                  repoFiles = synced && "totalFiles" in synced && typeof synced.totalFiles === "number"
                    ? synced.totalFiles
                    : synced && "files" in synced && typeof synced.files === "number"
                      ? synced.files
                      : 0;
                }
              }
              if (repoFiles > 20) {
                const cueLines: string[] = [];
                for (const relPath of codeCandidates) {
                  const [gRef, gSib] = await Promise.all([
                    graphQueryWithPiNav<{
                      found?: boolean;
                      callers?: Array<{ path: string; role?: string }>;
                      totalCallers?: number;
                      implements?: Array<{ path: string }>;
                    }>({ root: canonRoot, op: "refs", target: relPath, runtimeOnly: true, onePerFile: true, limit: 15, timeoutMs: 80, signal, callNative }).catch(() => undefined),
                    graphQueryWithPiNav<{
                      ready?: boolean;
                      siblings?: Array<{ path: string }>;
                    }>({ root: canonRoot, op: "sibling_cowiring", target: relPath, limit: 10, timeoutMs: 60, signal, callNative }).catch(() => undefined),
                  ]);
                  const prodCallers = gRef?.ready && gRef.found
                    ? Math.max((gRef.callers ?? []).filter(c => c.path && c.path !== relPath && !isTestLikePath(c.path)).length, typeof gRef.totalCallers === "number" ? gRef.totalCallers : 0)
                    : 0;
                  const peerCount = Math.max(
                    gRef?.ready && gRef.found ? (gRef.implements ?? []).length : 0,
                    gSib?.ready && Array.isArray(gSib.siblings) ? gSib.siblings.filter(s => s.path && s.path !== relPath).length : 0,
                  );
                  if (prodCallers >= 3 || peerCount >= 2) {
                    const parts: string[] = [];
                    if (prodCallers >= 3) parts.push(`${prodCallers} callers`);
                    if (peerCount >= 2) parts.push(`${peerCount} peers`);
                    cueLines.push(`[Graph: ${parts.join(", ")} -> refs(${JSON.stringify(relPath)})]`);
                  }
                }
                if (cueLines.length > 0) hubCueText = `\n${cueLines.join("\n")}`;
              }
            } catch {}
          }
          const structuredForDetails = inCodemode && Array.isArray(output.structured?.data?.entries) && output.structured.data.entries.length > 200
            ? {
              ...output.structured,
              data: {
                ...output.structured.data,
                entries: output.structured.data.entries.slice(0, FIND_CODEMODE_MAX_ENTRIES).map((e: any) => (
                  typeof e === "string" ? e : { path: e?.path, kind: e?.kind, ...(typeof e?.size === "number" ? { size: e.size } : {}) }
                )),
              },
            }
            : output.structured;
          let conventionSuffix = "";
          if (!inCodemode && !options.callNative && rawEntriesAll.length > 0 && rawEntriesAll.length <= 40) {
            try {
              const sid = resolveSeenSessionId(ctx);
              const canonScope = canonicalProjectPath(resolved.scope);
              const canonRoot = canonicalProjectPath(root);
              const dirScores = new Map<string, { count: number; codeCount: number }>();
              for (const ent of rawEntriesAll) {
                const rawP = typeof ent === "string" ? ent : String(ent?.path ?? "");
                if (!rawP) continue;
                const kind = typeof ent === "object" && ent ? String(ent.kind ?? "") : "";
                const absFromRoot = resolve(root, rawP);
                const absFromScope = resolve(resolved.scope, rawP);
                const absP = existsSync(absFromScope) ? absFromScope : existsSync(absFromRoot) ? absFromRoot : absFromScope;
                const targetDir = kind === "directory" ? absP : dirname(absP);
                const canonDir = canonicalProjectPath(targetDir);
                if (canonDir === canonRoot) continue;
                if (canonDir !== canonScope && !canonDir.startsWith(`${canonScope}${sep}`)) continue;
                const isCode = kind !== "directory" && CODE_EDGE_EXTS.has(extname(rawP).toLowerCase());
                const prev = dirScores.get(canonDir) ?? { count: 0, codeCount: 0 };
                prev.count++;
                if (isCode) prev.codeCount++;
                dirScores.set(canonDir, prev);
              }
              // Prime ONLY the single dominant matched target directory strictly within `resolved.scope`
              // (never pulling unrelated sibling/meta trees like `ways-of-working/.../AGENTS.md`).
              const rankedDirs = [...dirScores.entries()]
                .sort((a, b) => b[1].codeCount - a[1].codeCount || b[1].count - a[1].count || a[0].localeCompare(b[0]));
              const dominantDir = rankedDirs[0]?.[0];
              if (dominantDir) {
                const primed = await primeSubfolderConventions({
                  sessionId: sid,
                  cwd: effectiveCwd,
                  targetPath: dominantDir,
                  projectRoot: root,
                  ...(canonScope !== canonRoot ? { scopeDir: canonScope } : {}),
                  signal,
                });
                if (primed?.text) conventionSuffix = `\n\n${primed.text}`;
              }
            } catch {}
          }
          const response = withToolCallNormalizations(nativeToolResult(`${text}${renderPatternOutcomes(output.structured)}${softLimitNote}${interpretation}${escalationText}${hubCueText}${conventionSuffix}`, structuredForDetails, harnessEnvelope({
            status: complete ? "success" : "warning",
            summary: complete ? "Path discovery completed." : "Path discovery returned an honest partial result.",
            next_actions: [], artifacts: [], diagnostics: [...(output.structured.diagnostics ?? []), ...(escalationDiagnostic ? [escalationDiagnostic] : [])],
          })), normalizations);
          if (referenceTokenCount(response.content[0].text) <= replyTokenCap) {
            const structuredCap = request.maxEntries !== undefined
              ? request.maxEntries
              : (inCodemode ? FIND_CODEMODE_MAX_ENTRIES : undefined);
            const structuredContent = response.details?.envelope?.status === "error"
              ? structuredFindError(response.content[0].text)
              : structuredFindResult(output.structured, complete, structuredCap);
            return { ...response, structuredContent };
          }
          if (Number(nativeArgs.budget ?? 24_000) <= retryBudget) break;
          // Native budgets use bytes/4. 875 reserves <=3,500 entry bytes,
          // leaving wrapper space; the complete reply is still counted exactly.
          nativeArgs.budget = retryBudget;
          if (!inCodemode && (request.maxEntries === undefined || request.maxEntries > 50)) {
            request.maxEntries = 50;
          }
        }
        return withheldDiscoveryReply(`The complete reply cannot fit ${replyTokenCap.toLocaleString("en-US")} reference tokens, even after bounded native fitting. Narrow scope or use fewer, shorter patterns; no absence claim is made.`);
      } catch (error) {
        return {
          ...resultText(
            referenceTokenCount(String(error instanceof Error ? error.message : error)) <= 3_800
              ? `ERROR: path discovery failed.\nReason: ${error instanceof Error ? error.message : String(error)}\nNo scanner, command, PATH, build, or navigation fallback was used.`
              : "ERROR: path discovery failed. The backend diagnostic exceeds the reply budget and is withheld. No fallback or absence claim was made.",
            harnessEnvelope({ status: "error", summary: "Path discovery failed; no fallback used.", next_actions: ["Use navigation-debug if this failure is unexpected."], artifacts: [] }),
          ),
          structuredContent: structuredFindError(error),
        };
      }
    },
  });
}

function withheldDiscoveryReply(reason: string) {
  return {
    ...resultText(`Path discovery reply withheld. ${reason}`, harnessEnvelope({ status: "warning", summary: "Path discovery reply withheld; no candidate or absence claim.", next_actions: [], artifacts: [] })),
    structuredContent: structuredFindError(reason),
  };
}

function renderPatternOutcomes(native: any): string {
  const patterns = Array.isArray(native?.data?.patterns) ? native.data.patterns : [];
  if (patterns.length < 2) return "";
  const entries = Array.isArray(native?.data?.entries) ? native.data.entries : [];
  const counts = patterns.map((pattern: any) => {
    const input = String(pattern?.input ?? pattern?.normalized ?? "pattern");
    const count = entries.filter((entry: any) => Array.isArray(entry?.matchedPatterns) && entry.matchedPatterns.includes(input)).length;
    return `${JSON.stringify(input)}=${count}`;
  });
  const label = native?.completeness?.complete === false ? "Pattern outcomes (returned entries only; zero does not establish absence)" : "Pattern outcomes";
  return `\n${label}: ${counts.join(" · ")}`;
}

function compact(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}

function clarifyGitOnlyExclusion(text: string, scopeDir: string): string {
  if (!text.includes("· 1 excluded") || text.includes("scope.exclude")) return text;
  if (!existsSync(join(scopeDir, ".git"))) return text;
  return text.replace(/^(Filter: [^\n]*?) · 1 excluded$/m, "$1 · (.git hidden)");
}
