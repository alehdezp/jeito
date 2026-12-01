import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { callPiNav } from "../core/pi-nav-native.ts";
import { referenceTokenCount } from "../core/harness-result.ts";
import { createMarkdownFrontmatterExposureState, MARKDOWN_FRONTMATTER_BUDGET, type MarkdownFrontmatterExposureState } from "../core/markdown-frontmatter.ts";
import { READ_EXPLICIT_FULL_TOKENS, READ_TEXT_TOKENS, renderRead, renderReadBatch, splitPathSelector } from "../core/read-renderer.ts";
import { S } from "../core/schema.ts";
import { renderReadCall, renderReadResult } from "../core/tui-render.ts";
import { asToolCallValidationError, invalidToolCallResult, ToolCallValidationError } from "../core/tool-call-contract.ts";
import { READ_OUTPUT_SCHEMA, recordLastStructuredResult, structuredReadBatch, structuredReadError, structuredReadSingle, validationIssue, type StructuredReadEdges } from "../core/structured-output.ts";
import { attachGitHeadShiftNotice } from "../core/git-head-guard.ts";
import { detectProjectRoot } from "../core/project-root.ts";
import { formatReadEdgesFooter, hasShownCodemodeEdges, hasShownEdgesFooter, isAmbientEdgesEnabled, isTestLikePath, markCodemodeEdgesShown, markEdgesFooterShown, resolveReadEdges, type ReadEdgesData } from "../core/edges-footer.ts";
import { normalizeReadArgs } from "../core/intent-normalizer.ts";
import { buildCompactSymbolConnectedFooter, buildConnectedSlice } from "../core/connected-slice.ts";
import { evaluateExpectation } from "../core/expect-check.ts";
import { getSessionSeenLedger, resolveSeenSessionId } from "../core/session-seen-ledger.ts";
import { redactText } from "../core/redaction.ts";
import { prewarmLspForFile } from "../core/lsp-validation.ts";
import { expandTilde } from "../core/path-resolve.ts";

const MUTATION_TOOL_NAMES = new Set(["edit", "write", "multi_edit", "apply_patch", "patch", "notebook_edit"]);

function sessionCanMutate(pi: ExtensionAPI, ctx: unknown): boolean {
  const c = ctx as Record<string, unknown> | undefined;
  if (c?.readOnly === true || c?.readonly === true) return false;
  const getActive = (pi as unknown as { getActiveTools?: () => unknown })?.getActiveTools;
  if (typeof getActive !== "function") return true;
  try {
    const active = getActive.call(pi);
    if (!Array.isArray(active)) return true;
    return active.some(tool => {
      const name = typeof tool === "string" ? tool : (tool as { name?: unknown } | null)?.name;
      return typeof name === "string" && MUTATION_TOOL_NAMES.has(name);
    });
  } catch {
    return true;
  }
}

const SIBLING_WORKTREE_CACHE_TTL_MS = 5_000;
const siblingWorktreeCache = new Map<string, { fetchedAt: number; worktrees: string[] }>();

function listSiblingWorktrees(effectiveCwd: string): string[] {
  let canonCwd: string;
  try { canonCwd = realpathSync(effectiveCwd); } catch { canonCwd = resolve(effectiveCwd); }
  const rootKey = (() => {
    const root = detectProjectRoot(canonCwd).root;
    try { return realpathSync(root); } catch { return resolve(root); }
  })();
  const now = performance.now();
  let allWorktrees: string[] | undefined;
  const cached = siblingWorktreeCache.get(rootKey);
  if (cached && now - cached.fetchedAt <= SIBLING_WORKTREE_CACHE_TTL_MS) {
    allWorktrees = cached.worktrees;
  } else {
    allWorktrees = [];
    try {
      const stdout = execFileSync("git", ["worktree", "list", "--porcelain"], {
        cwd: canonCwd,
        encoding: "utf8",
        timeout: 1_500,
        stdio: ["ignore", "pipe", "ignore"],
      });
      for (const line of stdout.split(/\r?\n/)) {
        if (line.startsWith("worktree ")) {
          const rawWt = line.slice("worktree ".length).trim();
          if (!rawWt) continue;
          try { allWorktrees.push(realpathSync(rawWt)); }
          catch { allWorktrees.push(resolve(rawWt)); }
        }
      }
    } catch {
      allWorktrees = [];
    }
    siblingWorktreeCache.set(rootKey, { fetchedAt: now, worktrees: allWorktrees });
  }
  return allWorktrees.filter(wt => canonCwd !== wt && !canonCwd.startsWith(`${wt}${sep}`));
}

function findSubprojectMatches(baseDir: string, cleanRel: string): Array<{ rel: string; abs: string }> {
  const hits: Array<{ rel: string; abs: string }> = [];
  const seenCanon = new Set<string>();
  const tryFile = (candidate: string) => {
    try {
      if (!existsSync(candidate) || !statSync(candidate).isFile()) return;
      const canon = realpathSync(candidate);
      if (seenCanon.has(canon)) return;
      seenCanon.add(canon);
      hits.push({ rel: relative(baseDir, candidate).replace(/\\/g, "/"), abs: canon });
    } catch {}
  };
  tryFile(join(baseDir, "frontend", cleanRel));
  for (const container of ["packages", "apps", "extensions"]) {
    const containerDir = join(baseDir, container);
    try {
      if (!existsSync(containerDir) || !statSync(containerDir).isDirectory()) continue;
      for (const ent of readdirSync(containerDir, { withFileTypes: true })) {
        if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
        tryFile(join(containerDir, ent.name, cleanRel));
      }
    } catch {}
  }
  return hits;
}

type MissingReadRecovery =
  | { kind: "none" }
  | { kind: "subproject"; relPath: string; fullRequestPath: string }
  | { kind: "ambiguous_subproject"; candidates: string[] }
  | { kind: "suggested"; candidates: string[] }
  | { kind: "sibling_worktree"; matches: Array<{ worktree: string; absPath: string }> };

function recoverMissingReadPath(effectiveCwd: string, rawRequestPath: string): MissingReadRecovery {
  const parsed = splitPathSelector(rawRequestPath);
  const filePart = parsed.filePath;
  if (!filePart || isAbsolute(filePart) || filePart.startsWith("~")) return { kind: "none" };
  const cleanRel = filePart.replace(/^\.\//, "");
  if (!cleanRel || cleanRel.startsWith("..")) return { kind: "none" };
  const selectorSuffix = rawRequestPath.startsWith(filePart) ? rawRequestPath.slice(filePart.length) : "";

  // (a) Immediate workspace subprojects in the SAME worktree
  const subMatches = findSubprojectMatches(effectiveCwd, cleanRel);
  if (subMatches.length === 1) {
    return {
      kind: "subproject",
      relPath: subMatches[0]!.rel,
      fullRequestPath: `${subMatches[0]!.rel}${selectorSuffix}`,
    };
  }
  if (subMatches.length > 1) {
    return { kind: "ambiguous_subproject", candidates: subMatches.map(m => m.rel) };
  }

  // (b) Sibling git worktrees (never silently read another branch's bytes as if local!)
  const siblings = listSiblingWorktrees(effectiveCwd);
  const siblingMatches: Array<{ worktree: string; absPath: string }> = [];
  const seenAbs = new Set<string>();
  for (const wt of siblings) {
    const direct = join(wt, cleanRel);
    try {
      if (existsSync(direct) && statSync(direct).isFile()) {
        const canon = realpathSync(direct);
        if (!seenAbs.has(canon)) {
          seenAbs.add(canon);
          siblingMatches.push({ worktree: wt, absPath: canon });
        }
      }
    } catch {}
    for (const sub of findSubprojectMatches(wt, cleanRel)) {
      if (!seenAbs.has(sub.abs)) {
        seenAbs.add(sub.abs);
        siblingMatches.push({ worktree: wt, absPath: sub.abs });
      }
    }
  }
  if (siblingMatches.length > 0) {
    return { kind: "sibling_worktree", matches: siblingMatches };
  }
  return { kind: "none" };
}

async function recoverMissingReadPathWithRepoFuzzy(
  effectiveCwd: string,
  rawRequestPath: string,
  signal?: AbortSignal,
): Promise<MissingReadRecovery> {
  const fast = recoverMissingReadPath(effectiveCwd, rawRequestPath);
  if (fast.kind !== "none") return fast;
  const parsed = splitPathSelector(rawRequestPath);
  const filePart = parsed.filePath;
  if (!filePart || isAbsolute(filePart) || filePart.startsWith("~")) return { kind: "none" };
  const cleanRel = filePart.replace(/^\.\//, "").replace(/\\/g, "/");
  if (!cleanRel || cleanRel.startsWith("..")) return { kind: "none" };
  const base = basename(cleanRel);
  if (!base || base.length < 2) return { kind: "none" };
  const selectorSuffix = rawRequestPath.startsWith(filePart) ? rawRequestPath.slice(filePart.length) : "";
  const projectRoot = detectProjectRoot(effectiveCwd).root;
  try {
    const found = await callPiNav({
      root: projectRoot,
      operation: "pi_nav_files",
      args: { pattern: base, scope: projectRoot, type: "file", visibility: "project", budget: 2_000 },
      timeoutMs: 500,
      signal,
    });
    const rawEntries = Array.isArray(found?.structured?.data?.entries)
      ? (found.structured.data.entries as Array<string | { path?: string }>)
      : [];
    const paths = rawEntries
      .map(e => (typeof e === "string" ? e : String(e?.path ?? "")))
      .map(p => p.trim())
      .filter(Boolean)
      .map(p => {
        const abs = isAbsolute(p) ? p : resolve(projectRoot, p);
        const rel = relative(effectiveCwd, abs).replace(/\\/g, "/");
        return rel && !rel.startsWith("..") ? rel : p.replace(/\\/g, "/");
      });
    const unique = [...new Set(paths)];
    if (unique.length === 0) return { kind: "none" };
    const suffixMatches = unique.filter(p => p === cleanRel || p.endsWith(`/${cleanRel}`));
    if (suffixMatches.length === 1) {
      return { kind: "subproject", relPath: suffixMatches[0]!, fullRequestPath: `${suffixMatches[0]!}${selectorSuffix}` };
    }
    if (suffixMatches.length > 1) {
      return { kind: "suggested", candidates: suffixMatches.slice(0, 6) };
    }
    return { kind: "suggested", candidates: unique.slice(0, 6) };
  } catch {
    return { kind: "none" };
  }
}
const PATH_DESCRIPTION = "One file, with selectors after it:\n- :20..40 a line range (- also accepted) · :20+10 ten lines · :20- to the end;\n- ::name or :name a function or class (single : and :: work identically for code symbols) · ::parent/heading#LEVEL a Markdown section (format below; a repeated heading resolves to its first occurrence, so use its line range for later ones);\n- comma-separated chunks combine distant regions of the same file in one call;\n- bare path returns the complete numbered file (<=400 lines / <=32 KB) or a symbol outline with exact :start..end ranges (all numbered reads return [path#HASH] ready for edit; use :full whenever you want the complete numbered file);\n- :raw plain text (includes hash on workspace files, omitted on .cache/web/); alone for the whole file, or appended to selectors for selected text.\n\nTo read a Markdown section, the selector is the heading lowercased with words joined by '-', punctuation dropped, prefixed by its parent headings joined by '/', ending in #LEVEL where LEVEL is the heading depth (# = 1, ## = 2, ### = 3). So '## The plan proposed, not yet executed' under '# The plan' is ::the-plan/the-plan-proposed-not-yet-executed#2.\n\nImages come back as the picture. Large files return a map of the file with block anchors — follow the named range instead of re-reading.";

// DeepSeek requires function parameters to have a top-level object schema.
// Keep the path/paths exclusivity check in validateReadRequest() so providers
// that reject a root-level anyOf can still receive this tool definition.
export const readParams = {
  type: "object",
  properties: {
    path: S.string(PATH_DESCRIPTION),
    paths: {
      type: "array",
      minItems: 1,
      maxItems: 8,
      items: { type: "string", maxLength: 4096 },
      description: "Up to 8 files in one call, each keeping its own result and errors. The comma form is the shortcut: 'a.ts:1..10,b.ts:2..8' packs several into one string and is expanded for you.",
    },
    full: S.boolean("When true, deliver the complete numbered file (equivalent to :full selector)."),
    cwd: S.string("Optional working directory to resolve relative paths against (defaults to session cwd)."),
    redactSecrets: S.boolean("When true, redact secret env values, Bearer tokens, and API-key-like strings from returned text/rawText."),
  },
  description: "Read one known file with path, or an ordered batch with paths. Both may be supplied and are merged into one batch.",
};
const SINGLE_COLON_SYMBOL_SUFFIX_RE = /:[A-Za-z_$][A-Za-z0-9_$.]*$/;

function normalizeReadWithExtras(raw: unknown): unknown {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const src = raw as Record<string, unknown>;
    const rawPath = typeof src.path === "string"
      ? src.path
      : typeof src.file_path === "string"
        ? src.file_path
        : typeof src.file === "string"
          ? src.file
          : undefined;
    if (typeof rawPath === "string" && rawPath.trim()) {
      const base = rawPath.trim();
      const hasSingleColonSym = !/:(?:full|raw)$/i.test(base) && SINGLE_COLON_SYMBOL_SUFFIX_RE.test(base);
      const hasStartEnd = typeof src.startLine === "number" || typeof src.endLine === "number";
      const hasOffsetLimit = typeof src.offset === "number" || typeof src.limit === "number";
      if (hasSingleColonSym && (hasStartEnd || hasOffsetLimit)) {
        throw new Error("Read refused: path already carries a selector; do not pass both inline selector and offset/startLine.");
      }
      if (hasSingleColonSym && (src.lines !== undefined || src.symbol !== undefined || src.section !== undefined)) {
        const cleaned = { ...src };
        delete cleaned.lines;
        delete cleaned.symbol;
        delete cleaned.section;
        return normalizeReadArgs(cleaned);
      }
    }
  }
  return normalizeReadArgs(raw);
}

export function registerReadTool(
  pi: ExtensionAPI,
  frontmatterExposureState: MarkdownFrontmatterExposureState = createMarkdownFrontmatterExposureState(),
  options: { isCodemodeCall?: (toolCallId: string) => boolean } = {},
): void {
  pi.registerTool({
    name: "read",
    label: "read",
    renderShell: "self",
    description: "Read files, named code symbols, Markdown sections, and images. Use selectors for the parts you need. For text files, a bare path returns numbered source when small enough (<=400 lines / <=64 KB), or a navigable summary. Numbered source with an edit hash is ready to edit. Single-symbol reads like read('src/a.ts::Symbol') or read('src/a.ts:Symbol') automatically attach a compact [Connected] footer with 1-hop parameter/return types and top production callers. One call can carry several selectors at once: read({paths:['docs/harness-doctrine.md::navigation-harness-doctrine/evidence-capabilities-not-routes#2','src/tools/read.ts::splitMultiFilePaths,96..106']}).",
    promptGuidelines: ["Combine several selectors of one file in a single call when the parts answer one question, and batch several files in one call when none of them changes what to read next — read one at a time when each read decides the next. docs_search returns the exact section selector; copy it instead of hand-building the slug. Use a returned selector correction or candidate when it matches the intended target."],
    parameters: readParams,
    outputSchema: READ_OUTPUT_SCHEMA as any,
    renderCall: renderReadCall,
    renderResult: renderReadResult,
    prepareArguments(args: unknown) { return normalizeReadWithExtras(args) as any; },
    async execute(toolCallId, rawParams, signal, _onUpdate, ctx) {
      const params = normalizeReadWithExtras(rawParams);
      const ctxCallId = typeof (ctx as any)?.toolCallId === "string" ? (ctx as any).toolCallId : undefined;
      const inCodemode = Boolean(options.isCodemodeCall?.(toolCallId) || (ctxCallId && options.isCodemodeCall?.(ctxCallId)));
      let request: { path?: string; paths?: string[]; connect?: boolean; fresh?: boolean; dedupe?: "session" | "none"; cwd?: string; redactSecrets?: boolean; expect?: string };
      try {
        request = validateReadRequest(params);
      } catch (error) {
        const invalid = invalidToolCallResult("read", asToolCallValidationError(error, { accepted: ["{path:'src/file.ts:20..40'}", "{paths:['src/a.ts','src/b.ts:10..20']}", "{path:'src/file.ts::Symbol'}"], guidance: ["Supply path and/or paths."], received: params }));
        const reply = referenceTokenCount(invalid.content[0].text) <= 8_000 ? invalid : invalidToolCallResult("read", new ToolCallValidationError("The detailed diagnostic exceeds the 8,000-reference-token Read ceiling and was withheld.", { guidance: ["Use documented parameters with shorter paths; nothing ran."] }));
        return { ...reply, structuredContent: structuredReadError(validationIssue(reply)) };
      }
      const effectiveCwd = request.cwd ? resolve(ctx.cwd, expandTilde(request.cwd)) : ctx.cwd;
      const branchEntries = ctx?.sessionManager?.getBranch?.();
      const seenSessionId = resolveSeenSessionId(ctx);
      const seenLedger = getSessionSeenLedger(seenSessionId);
      if (branchEntries) seenLedger.syncBranchCompressMarker(branchEntries);

      if (request.path !== undefined && request.connect) {
        let effectivePath = request.path;
        let fuzzyPrefix = "";
        let slice = await buildConnectedSlice({
          cwd: effectiveCwd,
          path: effectivePath,
          fresh: request.fresh,
          dedupe: request.dedupe,
          sessionId: seenSessionId,
          branchEntries,
          signal,
          frontmatterExposureState,
          inCodemode,
          ledger: seenLedger,
        });
        if (!slice.ok) {
          let msg = slice.error ?? slice.text;
          const missingPath = splitPathSelector(request.path).filePath;
          const isMissing = /file not found|ENOENT/i.test(msg);
          if (isMissing) {
            const recovery = recoverMissingReadPath(effectiveCwd, request.path);
            if (recovery.kind === "subproject") {
              effectivePath = recovery.fullRequestPath;
              fuzzyPrefix = `[FUZZY-RESOLVED: ${recovery.relPath}]\n`;
              slice = await buildConnectedSlice({
                cwd: effectiveCwd,
                path: effectivePath,
                fresh: request.fresh,
                dedupe: request.dedupe,
                sessionId: seenSessionId,
                branchEntries,
                signal,
                frontmatterExposureState,
                inCodemode,
                ledger: seenLedger,
              });
            } else if (recovery.kind === "sibling_worktree") {
              const first = recovery.matches[0]!;
              const extra = recovery.matches.length > 1 ? ` (+${recovery.matches.length - 1} more)` : "";
              msg = `Not in current worktree; exists at ${first.absPath}${extra}\nPass cwd: ${JSON.stringify(first.worktree)} or full path to read it.`;
            } else if (recovery.kind === "ambiguous_subproject") {
              msg = `Not found at ${missingPath}; multiple subproject matches: ${recovery.candidates.join(", ")}. Pass the explicit path.`;
            }
          }
          if (!slice.ok) {
            const isRefusal = /Read refused:|Raw extraction|binary|exceeds|too large|directory|not a regular file/i.test(msg);
            const errReply = {
              isError: true,
              content: [{ type: "text" as const, text: msg }],
              details: { exists: !isMissing, path: missingPath, refused: !isMissing && isRefusal },
              structuredContent: structuredReadError(msg, {
                exists: !isMissing,
                path: missingPath,
                status: isMissing ? "error" : "refused",
              }),
            };
            recordLastStructuredResult("read", rawParams, errReply.structuredContent, request);
            return errReply;
          }
        }
        let finalText = `${fuzzyPrefix}${request.redactSecrets ? redactText(slice.text) : slice.text}`;
        const primaryIntervals = slice.primary?.intervals;
        const primarySeen = slice.seen.find(s => s.canonicalPath === slice.canonicalPath);
        const reply = {
          content: [{ type: "text" as const, text: finalText }],
          details: {
            tag: slice.hash,
            path: slice.path,
            canonicalPath: slice.canonicalPath,
            intervals: primaryIntervals,
            digest: primarySeen?.digest,
            blocks: primarySeen?.blocks,
            seen: slice.seen,
            seenPointers: slice.seenPointers,
            connected: true,
          },
          structuredContent: structuredReadSingle({
            text: finalText,
            tag: slice.hash,
            displayPath: slice.path,
            canonicalPath: slice.canonicalPath,
            intervals: primaryIntervals,
            digest: primarySeen?.digest,
            complete: slice.primary?.complete,
            summarized: slice.primary?.summarized,
            full: slice.primary?.full,
          }, { seenPointers: slice.seenPointers }),
        };
        const projectRoot = detectProjectRoot(slice.canonicalPath ?? effectiveCwd).root;
        if (slice.canonicalPath) prewarmLspForFile(slice.canonicalPath, projectRoot, { hasSession: Boolean(ctx?.sessionManager), canMutate: sessionCanMutate(pi, ctx) });
        const finalReply = attachGitHeadShiftNotice(reply, projectRoot, READ_TEXT_TOKENS);
        recordLastStructuredResult("read", rawParams, finalReply.structuredContent, request);
        return finalReply;
      }

      if (request.path !== undefined) {
        let effectivePath = request.path;
        let fuzzyPrefix = "";
        let result: Awaited<ReturnType<typeof renderRead>>;
        try {
          result = await renderRead({ cwd: effectiveCwd, path: effectivePath, signal, frontmatterExposureState, frontmatterMaxBytes: MARKDOWN_FRONTMATTER_BUDGET, inCodemode, redactSecrets: request.redactSecrets });
        } catch (error) {
          if (signal?.aborted && error instanceof Error && error.name === "AbortError") {
            throw error;
          }
          let msg = error instanceof Error ? error.message : String(error);
          const missingPath = splitPathSelector(request.path).filePath;
          const isMissing = /file not found|ENOENT/i.test(msg);
          let recoveredResult: Awaited<ReturnType<typeof renderRead>> | undefined;
          if (isMissing) {
            const recovery = await recoverMissingReadPathWithRepoFuzzy(effectiveCwd, request.path, signal);
            if (recovery.kind === "subproject") {
              effectivePath = recovery.fullRequestPath;
              fuzzyPrefix = `[FUZZY-RESOLVED: ${recovery.relPath}]\n`;
              recoveredResult = await renderRead({ cwd: effectiveCwd, path: effectivePath, signal, frontmatterExposureState, frontmatterMaxBytes: MARKDOWN_FRONTMATTER_BUDGET, inCodemode, redactSecrets: request.redactSecrets });
            } else if (recovery.kind === "sibling_worktree") {
              const first = recovery.matches[0]!;
              const extra = recovery.matches.length > 1 ? ` (+${recovery.matches.length - 1} more)` : "";
              msg = `Not in current worktree; exists at ${first.absPath}${extra}\nPass cwd: ${JSON.stringify(first.worktree)} or full path to read it.`;
            } else if (recovery.kind === "ambiguous_subproject") {
              msg = `Not found at ${missingPath}; multiple subproject matches: ${recovery.candidates.join(", ")}. Pass the explicit path.`;
            } else if (recovery.kind === "suggested") {
              msg = `File not found: ${missingPath}. Closest repo match(es): ${recovery.candidates.join(", ")}.`;
            }
          }
          if (!recoveredResult) {
            const isRefusal = /Read refused:|Raw extraction|binary|exceeds|too large|directory|not a regular file/i.test(msg);
            const errReply = {
              isError: true,
              content: [{ type: "text" as const, text: msg }],
              details: { exists: !isMissing, path: missingPath, refused: !isMissing && isRefusal },
              structuredContent: structuredReadError(msg, {
                exists: !isMissing,
                path: missingPath,
                status: isMissing ? "error" : "refused",
              }),
            };
            recordLastStructuredResult("read", rawParams, errReply.structuredContent, request);
            return errReply;
          }
          result = recoveredResult;
        }
        const projectRoot = detectProjectRoot(result.canonicalPath ?? effectiveCwd).root;
        const parsedTarget = splitPathSelector(effectivePath);
        const explicitFull = parsedTarget.full === true || result.full === true;
        const tokenCeiling = inCodemode ? Number.MAX_SAFE_INTEGER : (explicitFull ? READ_EXPLICIT_FULL_TOKENS : READ_TEXT_TOKENS);
        const isConditionalHash = Boolean(
          result.conditionalUnchanged
          || (rawParams && typeof rawParams === "object" && !Array.isArray(rawParams) && typeof (rawParams as any).ifHash === "string"),
        );
        const isRefused = result.refused === true || typeof result.eofLines === "number" || /^\s*(?:The whole file was not delivered\.\n)?Read refused:/i.test(result.text);
        let text = `${fuzzyPrefix}${result.text}`;
        const extractSymbolHint = (selector: string | undefined): string | undefined => {
          if (!selector) return undefined;
          const trimmed = selector.trim();
          if (!trimmed || trimmed.includes(",") || trimmed.includes("#") || /^L?\d+/.test(trimmed)) return undefined;
          const tail = trimmed.split(/(?:::|\.)/).pop()?.trim() ?? "";
          return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(tail) ? tail : undefined;
        };
        const symbolHint = extractSymbolHint(result.resolvedSelector ?? parsedTarget.selector);
        let structuredEdges: StructuredReadEdges | undefined;
        let rawEdgesData: ReadEdgesData | undefined;
        let edgesElided = false;
        const skipDirectEdgesDuplicate = !inCodemode && Boolean(result.canonicalPath && hasShownEdgesFooter(seenSessionId, result.canonicalPath, symbolHint));
        const skipCodemodeEdgesDuplicate = inCodemode && Boolean(result.canonicalPath && result.tag && hasShownCodemodeEdges(seenSessionId, result.canonicalPath, result.tag, symbolHint));
        if (skipCodemodeEdgesDuplicate && isAmbientEdgesEnabled() && !isRefused && !result.image && !result.isDirectory && !isConditionalHash) {
          edgesElided = true;
        }
        const needsEdgesForExpect = Boolean(request.expect && /\bcallers?\b/i.test(request.expect));
        const shouldShowEdges = isAmbientEdgesEnabled()
          && !isRefused
          && !result.image
          && !result.isDirectory
          && !isConditionalHash
          && Boolean(result.canonicalPath)
          && !skipDirectEdgesDuplicate
          && !skipCodemodeEdgesDuplicate
          && (inCodemode || (!result.raw && Boolean(result.tag)));
        const shouldResolveEdges = shouldShowEdges
          || (needsEdgesForExpect && !isRefused && !result.image && !result.isDirectory && Boolean(result.canonicalPath));
        if (shouldResolveEdges && result.canonicalPath) {
          try {
            const isRangeOrSymbolScoped = Boolean((result.resolvedSelector ?? parsedTarget.selector) && !explicitFull);
            const edgesData = await resolveReadEdges({
              cwd: effectiveCwd,
              canonicalPath: result.canonicalPath,
              projectRoot,
              ...(symbolHint ? { symbolHint } : {}),
              ...(isRangeOrSymbolScoped ? { rangeScoped: true, readSliceText: result.text } : {}),
              ...(typeof result.lineCount === "number" ? { fileLineCount: result.lineCount } : {}),
              sessionId: seenSessionId,
              deadlineMs: inCodemode || needsEdgesForExpect ? 80 : 40,
              signal,
            });
            if (edgesData) {
              rawEdgesData = edgesData;
              if (shouldShowEdges) {
                if (inCodemode) {
                  const totalImporters = edgesData.totalImporters ?? edgesData.importers.length;
                  structuredEdges = {
                    imports: edgesData.imports,
                    importers: edgesData.importers.slice(0, 10),
                    totalImporters,
                    ...(edgesData.test ? { test: edgesData.test } : {}),
                    ...(edgesData.stories ? { stories: edgesData.stories } : {}),
                    docs: edgesData.docs,
                    ...(edgesData.coupled?.length ? { coupled: edgesData.coupled } : {}),
                    ...(edgesData.embeddedBy?.length ? { embeddedBy: edgesData.embeddedBy } : {}),
                    ...(edgesData.boundaryDocs?.length ? { boundaryDocs: edgesData.boundaryDocs } : {}),
                    ...(edgesData.implementers?.length ? { implementers: edgesData.implementers } : {}),
                    ...(edgesData.siblingOutlier ? { siblingOutlier: edgesData.siblingOutlier } : {}),
                  };
                  if (result.tag) {
                    markCodemodeEdgesShown(seenSessionId, result.canonicalPath, result.tag, symbolHint);
                  }
                } else {
                  const edgesFooter = formatReadEdgesFooter(edgesData);
                  if (edgesFooter) {
                    const candidate = `${text}\n${edgesFooter}`;
                    if (referenceTokenCount(candidate) <= tokenCeiling && Buffer.byteLength(candidate, "utf8") <= 45_000) {
                      text = candidate;
                      markEdgesFooterShown(seenSessionId, result.canonicalPath, symbolHint);
                    }
                  }
                }
              }
            }
          } catch {
            // Best-effort cross-file perception never blocks or fails read.
          }
        }
        let connectedFooterText: string | undefined;
        if (
          isAmbientEdgesEnabled()
          && Boolean(symbolHint)
          && !isRefused
          && !result.raw
          && !result.image
          && !result.isDirectory
          && !isConditionalHash
          && result.canonicalPath
          && !/\.mdx?$/i.test(result.canonicalPath)
        ) {
          try {
            const connectedFooter = await buildCompactSymbolConnectedFooter({
              cwd: effectiveCwd,
              canonicalPath: result.canonicalPath,
              projectRoot,
              symbolHint: symbolHint!,
              primaryText: result.text,
              maxTokens: 180,
              timeoutMs: 600,
              signal,
            });
            if (connectedFooter) {
              const candidate = `${text}\n${connectedFooter}`;
              if (referenceTokenCount(candidate) <= tokenCeiling) {
                text = candidate;
                connectedFooterText = connectedFooter;
              }
            }
          } catch {
            // Best-effort compact connected footer never blocks or fails read.
          }
        }
        const skipSeenFull = inCodemode
          ? Boolean(isRefused || result.image || result.isDirectory || isConditionalHash || !result.canonicalPath)
          : Boolean(isRefused || result.raw || result.image || result.isDirectory || isConditionalHash || !result.tag);
        const fullDelivered = Boolean(
          !skipSeenFull
          && result.complete === true
          && !result.summarized
          && (
            result.full === true
            || !parsedTarget.explicitSelector
            || (
              result.lineCount !== undefined
              && result.intervals?.length === 1
              && result.intervals[0]!.start === 1
              && result.intervals[0]!.end >= result.lineCount
            )
          ),
        );
        if (!isRefused && !result.raw && result.canonicalPath && result.digest && result.tag && result.intervals?.length) {
          seenLedger.record({
            canonicalPath: result.canonicalPath,
            displayPath: result.displayPath ?? result.canonicalPath,
            digest: result.digest,
            tag: result.tag,
            intervals: result.intervals,
            fullDelivered,
          });
        }
        if (!isRefused && !result.image && !result.isDirectory && result.canonicalPath) {
          prewarmLspForFile(result.canonicalPath, projectRoot, { hasSession: Boolean(ctx?.sessionManager), canMutate: sessionCanMutate(pi, ctx) });
        }
        const rawImporters = rawEdgesData?.importers ?? [];
        let readProdCallers: number | undefined;
        let readTestCallers: number | undefined;
        if (rawEdgesData) {
          readProdCallers = 0;
          readTestCallers = 0;
          for (const imp of rawImporters) {
            if (isTestLikePath(imp)) readTestCallers++;
            else readProdCallers++;
          }
        }
        const rawTotalCallers = rawEdgesData
          ? (rawEdgesData.totalImporters ?? rawImporters.length)
          : (structuredEdges?.totalImporters ?? structuredEdges?.importers?.length);
        const hasCallerData = !isRefused && rawTotalCallers !== undefined;
        const expectation = request.expect && !result.image
          ? evaluateExpectation(request.expect, {
            tool: "read",
            text,
            exists: !isRefused,
            totalCallers: hasCallerData ? rawTotalCallers : undefined,
            prodCallers: hasCallerData ? readProdCallers : undefined,
            testCallers: hasCallerData ? readTestCallers : undefined,
            hasCallerData,
            hasCycleData: false,
          })
          : undefined;
        const finalText = expectation ? `${expectation.badge}\n${text}` : text;
        const content = result.image ? { type: "image" as const, data: result.image.data, mimeType: result.image.mimeType } : { type: "text" as const, text: finalText };
        const baseStructured = structuredReadSingle(result, {
          ...(structuredEdges ? { edges: structuredEdges } : {}),
          ...(edgesElided ? { edgesElided: true } : {}),
          ...(connectedFooterText ? { textSuffix: connectedFooterText } : {}),
        });
        const reply = {
          content: [content],
          details: {
            tag: result.tag,
            path: result.displayPath,
            canonicalPath: result.canonicalPath,
            intervals: result.intervals,
            digest: result.digest,
            blocks: result.blocks,
            raw: result.raw,
            full: result.full,
            ...(structuredEdges ? { edges: structuredEdges } : {}),
            ...(edgesElided ? { edgesElided: true } : {}),
            ...(expectation ? { expectation } : {}),
            ...(isRefused ? { refused: true } : {}),
          },
          structuredContent: expectation
            ? {
              ...baseStructured,
              expectation: {
                expr: expectation.expr,
                matched: expectation.matched,
                ...(expectation.unverified ? { unverified: true } : {}),
                summary: expectation.summary,
              },
            }
            : baseStructured,
        };
        const finalReply = attachGitHeadShiftNotice(reply, projectRoot, tokenCeiling);
        recordLastStructuredResult("read", rawParams, finalReply.structuredContent, request);
        return finalReply;
      }
      const resolvedBatchPaths = await Promise.all(
        request.paths!.map(async rawEntry => {
          const parsed = splitPathSelector(rawEntry);
          const filePart = parsed.filePath;
          if (!filePart || isAbsolute(filePart) || filePart.startsWith("~")) return { input: rawEntry };
          const abs = resolve(effectiveCwd, filePart);
          if (existsSync(abs)) return { input: rawEntry };
          const rec = await recoverMissingReadPathWithRepoFuzzy(effectiveCwd, rawEntry, signal);
          if (rec.kind === "subproject") return { input: rec.fullRequestPath, fuzzyResolved: rec.relPath };
          if (rec.kind === "suggested") return { input: rawEntry, suggested: rec.candidates };
          if (rec.kind === "ambiguous_subproject") return { input: rawEntry, suggested: rec.candidates };
          return { input: rawEntry };
        }),
      );
      const result = await renderReadBatch({ cwd: effectiveCwd, paths: resolvedBatchPaths.map(r => r.input), signal, frontmatterExposureState, frontmatterMaxBytes: MARKDOWN_FRONTMATTER_BUDGET, inCodemode, redactSecrets: request.redactSecrets });
      const batchHints: string[] = [];
      for (let i = 0; i < resolvedBatchPaths.length; i++) {
        const info = resolvedBatchPaths[i]!;
        if (info.fuzzyResolved) {
          batchHints.push(`[FUZZY-RESOLVED: ${info.fuzzyResolved}]`);
        } else if (info.suggested?.length) {
          const missing = splitPathSelector(info.input).filePath;
          batchHints.push(`Closest repo match(es) for ${missing}: ${info.suggested.join(", ")}`);
          for (const f of result.files) {
            if (f.status === "error" && (f.path === missing || f.selectors.some(s => s.startsWith(missing)))) {
              f.error = `${f.error ?? "File not found"} Closest repo match(es): ${info.suggested.join(", ")}.`;
            }
          }
        }
      }
      let batchText = batchHints.length > 0 ? `${batchHints.join("\n")}\n${result.text}` : result.text;
      for (const file of result.files) {
        if (file.status === "shown" && !file.raw && file.canonicalPath && file.digest && file.tag && file.intervals?.length) {
          const hasExplicitSel = file.selectors.some(sel => splitPathSelector(sel).explicitSelector);
          seenLedger.record({
            canonicalPath: file.canonicalPath,
            displayPath: file.path ?? file.canonicalPath,
            digest: file.digest,
            tag: file.tag,
            intervals: file.intervals,
            fullDelivered: Boolean(file.complete === true && !file.summarized && (file.full === true || !hasExplicitSel)),
          });
        }
        if (file.status === "shown" && file.canonicalPath) {
          prewarmLspForFile(file.canonicalPath, detectProjectRoot(file.canonicalPath).root, { hasSession: Boolean(ctx?.sessionManager), canMutate: sessionCanMutate(pi, ctx) });
        }
      }
      const batchExpectation = request.expect
        ? evaluateExpectation(request.expect, {
          tool: "read",
          text: batchText,
          exists: result.files.length > 0 && result.files.every(f => f.status !== "error" && String(f.status) !== "refused"),
          hasCallerData: false,
          hasCycleData: false,
        })
        : undefined;
      if (batchExpectation) {
        batchText = `${batchExpectation.badge}\n${batchText}`;
      }
      const baseBatchStructured = structuredReadBatch(result);
      const batchStructured = batchExpectation
        ? {
          ...baseBatchStructured,
          expectation: {
            expr: batchExpectation.expr,
            matched: batchExpectation.matched,
            ...(batchExpectation.unverified ? { unverified: true } : {}),
            summary: batchExpectation.summary,
          },
        }
        : baseBatchStructured;
      const reply = {
        content: [{ type: "text", text: batchText }],
        details: {
          files: result.files,
          counts: result.counts,
          complete: result.complete,
          ...(batchExpectation ? { expectation: batchExpectation } : {}),
        },
        structuredContent: batchStructured,
      };
      const finalReply = attachGitHeadShiftNotice(reply, detectProjectRoot(effectiveCwd).root, READ_TEXT_TOKENS);
      recordLastStructuredResult("read", rawParams, finalReply.structuredContent, request);
      return finalReply;
    },
  });
}
const ALLOWED_READ_KEYS = new Set(["path", "paths", "connect", "fresh", "dedupe", "lines", "symbol", "section", "mode", "full", "cwd", "redactSecrets", "expect"]);

function validateReadRequest(params: unknown): { path?: string; paths?: string[]; connect?: boolean; fresh?: boolean; dedupe?: "session" | "none"; cwd?: string; redactSecrets?: boolean; expect?: string } {
  if (!params || typeof params !== "object" || Array.isArray(params)) throw new Error("Read refused: parameters must be an object with path and/or paths.");
  const value = params as Record<string, unknown>;
  const unknown = Object.keys(value).filter(key => !ALLOWED_READ_KEYS.has(key));
  if (unknown.length) throw new Error(`Read refused: unknown parameter${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}.`);
  if (value.connect !== undefined && typeof value.connect !== "boolean") throw new Error("Read refused: connect must be a boolean.");
  if (value.fresh !== undefined && typeof value.fresh !== "boolean") throw new Error("Read refused: fresh must be a boolean.");
  if (value.full !== undefined && typeof value.full !== "boolean") throw new Error("Read refused: full must be a boolean.");
  if (value.cwd !== undefined && typeof value.cwd !== "string") throw new Error("Read refused: cwd must be a string.");
  if (value.redactSecrets !== undefined && typeof value.redactSecrets !== "boolean") throw new Error("Read refused: redactSecrets must be a boolean.");
  if (value.expect !== undefined && typeof value.expect !== "string") throw new Error("Read refused: expect must be a string.");
  if (value.dedupe !== undefined && value.dedupe !== "session" && value.dedupe !== "none") throw new Error("Read refused: dedupe must be 'session' or 'none'.");
  const hasPath = Object.prototype.hasOwnProperty.call(value, "path");
  const hasPaths = Object.prototype.hasOwnProperty.call(value, "paths");
  if (!hasPath && !hasPaths) throw new Error("Read refused: supply path and/or paths.");
  // Collect all non-empty trimmed path strings from whichever parameter(s) are present.
  const items: string[] = [];
  if (hasPath) {
    if (typeof value.path !== "string") throw new Error("Read refused: path must be a string.");
    const trimmed = value.path.trim();
    if (trimmed.length > 4096) throw new Error("Read refused: path exceeds 4096 characters.");
    if (trimmed) items.push(trimmed);
  }
  if (hasPaths) {
    if (!Array.isArray(value.paths)) throw new Error("Read refused: paths must be an array of strings.");
    for (let i = 0; i < value.paths.length; i++) {
      if (!(i in value.paths) || typeof value.paths[i] !== "string") throw new Error(`Read refused: paths[${i}] must be a string.`);
      const trimmed = (value.paths[i] as string).trim();
      if (trimmed.length > 4096) throw new Error(`Read refused: paths[${i}] exceeds 4096 characters.`);
      if (trimmed) items.push(trimmed); // ponytail: silently skip empty/whitespace-only entries
    }
  }
  if (items.length === 0) throw new Error("Read refused: no non-empty path supplied.");

  // Expand comma-packed multi-file entries (agents pack "a.md:sel,b.md:sel" into one string).
  const expanded: string[] = [];
  for (const item of items) {
    const split = splitMultiFilePaths(item);
    if (split) expanded.push(...split.map(entry => expandTilde(entry)));
    else expanded.push(expandTilde(item));
  }
  if (expanded.length > 8) throw new Error(`Read refused: ${expanded.length} paths exceed the 8-item batch limit. Split into multiple calls.`);
  const trimmedCwd = typeof value.cwd === "string" ? value.cwd.trim() : "";
  const trimmedExpect = typeof value.expect === "string" ? value.expect.trim() : "";
  const extras = {
    ...(value.connect === true ? { connect: true } : {}),
    ...(value.fresh === true ? { fresh: true } : {}),
    ...(value.dedupe === "none" ? { dedupe: "none" as const } : {}),
    ...(trimmedCwd ? { cwd: trimmedCwd } : {}),
    ...(value.redactSecrets === true ? { redactSecrets: true } : {}),
    ...(trimmedExpect ? { expect: trimmedExpect } : {}),
  };
  if (expanded.length === 1) return { path: expanded[0], ...extras };
  return { paths: expanded, ...extras };
}


// ponytail: agents pack multiple file:selector entries into one string, or into both path and
// paths at once. A comma-separated segment whose file-part (before the first colon) ends with a
// dot-extension is a distinct file — bare range/section chunks (220-260, section/x#2) never match.
// Applied to every collected item so merged path+paths inputs also expand correctly.
const NUMERIC_RANGE_CHUNK = /^\d+(?:\.\.\d+|-\d*|\+\d+)?$/;

function splitMultiFilePaths(raw: string): string[] | undefined {
  const segments = raw.split(",").map(s => s.trim()).filter(s => s.length > 0);
  if (segments.length < 2) return undefined;
  const isFileLike = (s: string): boolean => {
    const head = (s.split(":")[0] ?? "").replace(/#[0-9a-f]{4,16}$/i, "");
    return !NUMERIC_RANGE_CHUNK.test(head) && /\.\w{1,10}$/.test(head);
  };
  if (segments.filter(isFileLike).length < 2) return undefined;
  const grouped: string[] = [];
  for (const segment of segments) {
    if (isFileLike(segment) || grouped.length === 0) grouped.push(segment);
    else grouped[grouped.length - 1] += `,${segment}`;
  }
  return grouped.length >= 2 && grouped.length <= 8 ? grouped : undefined;
}
