import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { S } from "../core/schema.ts";
import { executeWrite, appendMutationWarning } from "../core/write-core.ts";
import { renderWriteCall, renderWriteResult } from "../core/tui-render.ts";
import { scheduleQmdDocsRefresh } from "../core/qmd-docs-refresh.ts";
import { invalidateCorpusCache } from "../core/navigation-corpus-policy.ts";
import { clearEdgesFooterShown, invalidateEdgesCache } from "../core/edges-footer.ts";
import { rejectObsoleteNavigationParams } from "../core/navigation-clean.ts";
import { asToolCallValidationError, boundedInvalidToolCallResult, ToolCallValidationError } from "../core/tool-call-contract.ts";
import { WRITE_OUTPUT_SCHEMA, structuredWriteError, structuredWriteResult, validationIssue } from "../core/structured-output.ts";
import { normalizeWriteArgs } from "../core/intent-normalizer.ts";
import { invalidateSeenFileAcrossSessions } from "../core/session-seen-ledger.ts";
import { canonicalMutationPath, expandTilde } from "../core/path-resolve.ts";
import { resolveToolCwd } from "../core/path-resolve.ts";
import { findActiveLabForPath, formatLabReceiptTag } from "../core/lab-workspace.ts";
import { detectProjectRoot } from "../core/project-root.ts";
import { syncGraphPathsInBackground } from "../core/pi-nav-native.ts";
import { resolveSeenSessionId } from "../core/session-seen-ledger.ts";
import { recordSessionMutationForTelemetry } from "../core/unread-dependents.ts";
import { evaluateDiffAttackSurfaceReceipt } from "../core/seam-digest.ts";
import { primeSubfolderConventions } from "../core/subfolder-conventions.ts";
import { markSubtreePulseShown, peekSubtreePulseForSession } from "../core/frozen-project-map.ts";
import { resolveFrameRead } from "../core/frame-read.ts";

export const writeParams = S.object({
  path: S.string("Where to create; parent directories are made as needed. If the file exists, write refuses unless overwrite:true."),
  content: S.string("The complete file, written exactly as given (also supports zero-copy `content: \"{{@sa:slug}}\"` or `fromFrame` frame transfer)."),
  overwrite: S.boolean("Set true to replace an existing file; false or omitted creates only and refuses if the file already exists."),
  cwd: S.string("Optional working directory (absolute or relative to session cwd) for resolving relative path."),
  fromFrame: S.string("Optional saved FrameStore/subagent URI (e.g. 'sa:scout', 'ev_a1b2', 'last:bash') to write directly without re-typing content."),
}, ["path"]);

export function registerWriteTool(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "write",
    label: "write",
    renderShell: "self",
    description: "Create a new file, or replace one whole file on purpose — the counterpart to edit, which changes files in place. Use write only for a new file or a deliberate full rewrite; use edit for targeted changes to already observed source. Supports zero-copy `content: \"{{@sa:slug}}\"` and `fromFrame` transfer. Example: write({path:'src/new.ts', content:'the whole file'}). Returned hashes describe the final bytes.",
    parameters: writeParams,
    outputSchema: WRITE_OUTPUT_SCHEMA as any,
    renderCall: renderWriteCall,
    renderResult: renderWriteResult,
    prepareArguments(args: unknown) { return normalizeWriteArgs(args) as any; },
    async execute(toolCallId, rawParams: any, signal, _onUpdate, ctx) {
      const params: any = normalizeWriteArgs(rawParams);
      let effectiveCwd = ctx.cwd;
      try {
        rejectObsoleteNavigationParams("write", params, ["path", "content", "overwrite", "cwd", "fromFrame"]);
        if (typeof params?.path !== "string" || !params.path.trim()) throw new ToolCallValidationError("write path is required and must be non-empty.", { received: params?.path });
        if (params.overwrite !== undefined && typeof params.overwrite !== "boolean") throw new ToolCallValidationError("write overwrite must be a boolean (true to replace existing, false or omitted to create only).", { received: params.overwrite, guidance: ["Use overwrite:false or omit overwrite when creating a new file; use overwrite:true only for an intentional whole-file replacement."] });
        if (params.cwd !== undefined) {
          if (typeof params.cwd !== "string" || !params.cwd.trim()) {
            throw new ToolCallValidationError("write cwd must be a non-empty directory path string.", { received: params.cwd });
          }
          effectiveCwd = resolveToolCwd(ctx.cwd, params.cwd.trim(), ctx).effectiveCwd;
          if (!existsSync(effectiveCwd) || !statSync(effectiveCwd).isDirectory()) {
            throw new ToolCallValidationError(`write cwd does not exist or is not a directory: ${params.cwd}`, { received: params.cwd });
          }
        }
        if (typeof params.fromFrame === "string" && params.fromFrame.trim() && params.content === undefined) {
          const rawFrameSpec = params.fromFrame.trim();
          const frameSpec = /:raw$/i.test(rawFrameSpec) ? rawFrameSpec : `${rawFrameSpec}:raw`;
          const frameRes = resolveFrameRead({
            rawPath: frameSpec,
            cwd: effectiveCwd,
            sessionId: resolveSeenSessionId(ctx),
          });
          if (!frameRes || frameRes.kind !== "handled") {
            throw new ToolCallValidationError(frameRes?.text ?? `Frame not found: ${params.fromFrame}`, { received: params.fromFrame });
          }
          params.content = frameRes.rawText ?? frameRes.text;
        }
        if (typeof params?.content !== "string") throw new ToolCallValidationError("write content is required and must be a string; an empty string is valid.", { received: typeof params?.content });
      } catch (error) {
        const invalid = boundedInvalidToolCallResult("write", asToolCallValidationError(error, { accepted: ["create: {path:'new/file.ts', content:'complete content'}", "replace: {path:'existing.ts', content:'complete content', overwrite:true}"], received: params }));
        return { ...invalid, structuredContent: structuredWriteError(invalid.content[0].text, validationIssue(invalid)) };
      }
      let result: Awaited<ReturnType<typeof executeWrite>>;
      try {
        result = await executeWrite({ cwd: effectiveCwd, path: params.path, content: params.content, overwrite: params.overwrite, signal, sessionId: resolveSeenSessionId(ctx) });
      } catch (error) {
        if (signal?.aborted && error instanceof Error && error.name === "AbortError") throw error;
        const msg = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text" as const, text: msg }],
          details: { status: "error", files: [], refreshPaths: [] },
          structuredContent: structuredWriteError(msg, msg),
          isError: true,
        };
      }
      if (result.details.files.some(file => file.effect === "landed")) {
        invalidateCorpusCache(effectiveCwd);
        invalidateEdgesCache(effectiveCwd);
        for (const file of result.details.files) {
          if (file.effect === "landed" && file.path) {
            const resolvedPath = resolve(effectiveCwd, file.path);
            invalidateCorpusCache(resolvedPath);
            invalidateEdgesCache(resolvedPath);
            const canonicalTarget = canonicalMutationPath(resolvedPath);
            clearEdgesFooterShown(canonicalTarget);
            invalidateSeenFileAcrossSessions(canonicalTarget);
            recordSessionMutationForTelemetry(resolveSeenSessionId(ctx), [canonicalTarget]);
          }
        }
        const landedWritePaths = result.details.files
          .filter(file => file.effect === "landed" && file.path)
          .map(file => canonicalMutationPath(resolve(effectiveCwd, file.path!)));
        if (landedWritePaths.length > 0) {
          syncGraphPathsInBackground(detectProjectRoot(landedWritePaths[0]!).root, landedWritePaths);
        }
      }
      let warning = "";
      try { if (result.details.refreshPaths.length) scheduleQmdDocsRefresh({ cwd: effectiveCwd, paths: result.details.refreshPaths, trigger: "write" }); }
      catch (error) { warning = `QMD refresh scheduling threw ${error instanceof Error ? error.name : "UnknownError"}.`; }
      if (warning) {
        result.text = appendMutationWarning(result.text, warning, "qmd_refresh");
        for (const file of result.details.files) file.confirmation.refresh = "unconfirmed";
      }
      if (result.details.files.some(file => file.effect === "landed")) {
        const writeSessionId = resolveSeenSessionId(ctx);
        try {
          const writeRoot = detectProjectRoot(effectiveCwd).root;
          const sp = peekSubtreePulseForSession(writeSessionId, resolve(effectiveCwd, params.path), writeRoot);
          if (sp) {
            result.text = `${sp.text}\n${result.text}`;
            markSubtreePulseShown(sp.key);
          }
        } catch {
          // Best-effort subtree pulse never blocks or fails write.
        }
        try {
          const primed = await primeSubfolderConventions({
            sessionId: writeSessionId,
            cwd: effectiveCwd,
            targetPath: resolve(effectiveCwd, params.path),
            signal,
            includeLocalHubWarning: true,
          });
          if (primed) {
            result.text = `${result.text}\n\n${primed.text}`;
          }
        } catch {
          // Best-effort subfolder convention auto-prime never blocks or fails write.
        }
        try {
          const landed = result.details.files.find(file => file.effect === "landed");
          const receipt = evaluateDiffAttackSurfaceReceipt({
            cwd: effectiveCwd,
            files: [{
              path: params.path,
              content: params.content,
              ...(landed?.hash ? { contentHash: landed.hash } : {}),
            }],
            editedPaths: [params.path],
            mode: "inline_edit",
          });
          if (receipt) {
            result.text = `${result.text}\n${receipt.text}`;
          }
        } catch {
          // Best-effort receipt never blocks or fails write.
        }
      }
      const activeWriteLab = findActiveLabForPath(effectiveCwd);
      if (activeWriteLab) {
        const landed = result.details.files.find(file => file.effect === "landed");
        if (landed) {
          result.text = `${formatLabReceiptTag(landed.path ?? params.path, landed.hash, activeWriteLab.branch)}\n${result.text}`;
        }
      }
      const finalWriteDetails = activeWriteLab
        ? { ...result.details, lab: { active: true, branch: activeWriteLab.branch, labRoot: activeWriteLab.labRoot, baseCwd: activeWriteLab.baseCwd } }
        : result.details;
      const structuredWrite = structuredWriteResult(result);
      const finalStructuredWrite = activeWriteLab
        ? { ...structuredWrite, lab: { active: true, branch: activeWriteLab.branch, labRoot: activeWriteLab.labRoot, baseCwd: activeWriteLab.baseCwd } }
        : structuredWrite;
      return { content: [{ type: "text", text: result.text }], details: finalWriteDetails, structuredContent: finalStructuredWrite, isError: result.details.status === "error" };
    }
  });
}
