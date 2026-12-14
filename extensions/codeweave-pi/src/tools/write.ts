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
import { WRITE_OUTPUT_SCHEMA, structuredWriteError, structuredWriteResult, validationIssue, type EditVerifyResult } from "../core/structured-output.ts";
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
import { validateLspPaths } from "../core/lsp-validation.ts";
import { boundVerifyOutput, runEditVerifyCommand } from "./edit.ts";

export const writeParams = S.object({
  path: S.string("Where to create a single file; parent directories are made as needed. If the file exists, write refuses unless overwrite:true. Omit when using files[]."),
  content: S.string("The complete file content for single-file write (also supports zero-copy frame transfer via `fromFrame`)."),
  overwrite: S.boolean("Set true to replace an existing file; false or omitted creates only and refuses if the file already exists."),
  files: S.array(
    S.object({
      path: S.string("File path relative to cwd (or absolute)."),
      content: S.string("Complete file content."),
      overwrite: S.boolean("Optional: set true to replace an existing file; defaults to false (create-only)."),
    }, ["path", "content"]),
    "Optional batch of up to 120 sibling files to create/overwrite atomically in 1 turn (preflight checks every file before writing any). Omit path/content when using files[].",
  ),
  verify: S.string("Optional shell check (<=90s) run in cwd ONCE after all written files land."),
  lsp: S.boolean("Optional: when true, run LSP/compiler validation once on all landed files after writing."),
  cwd: S.string("Optional working directory (absolute or relative to session cwd) for resolving relative path."),
  fromFrame: S.string("Optional saved FrameStore/subagent URI (e.g. 'sa:scout', 'ev_a1b2', 'last:bash') to write directly without re-typing content."),
}, []);

export function registerWriteTool(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "write",
    label: "write",
    renderShell: "self",
    description: "Create one new file or atomically create/overwrite a batch of sibling modules (`files: [{ path, content, overwrite? }, ...]`) in 1 turn — the counterpart to edit, which changes files in place (use write for new files or deliberate full rewrites; use edit for targeted changes to already observed source). Supports optional `verify` (shell command) and `lsp: true` (runs once after all files land), plus zero-copy `fromFrame` transfer. Example: write({files:[{path:'src/schema.rs', content:'...'}, {path:'src/main.rs', content:'...'}], verify:'cargo check'}). Returned hashes describe the final bytes.",
    parameters: writeParams,
    outputSchema: WRITE_OUTPUT_SCHEMA as any,
    renderCall: renderWriteCall,
    renderResult: renderWriteResult,
    prepareArguments(args: unknown) { return normalizeWriteArgs(args) as any; },
    async execute(toolCallId, rawParams: any, signal, _onUpdate, ctx) {
      const params: any = normalizeWriteArgs(rawParams);
      let effectiveCwd = ctx.cwd;
      let batchItems: Array<{ path: string; content: string; overwrite?: boolean }> | undefined;
      try {
        rejectObsoleteNavigationParams("write", params, ["path", "content", "overwrite", "files", "verify", "lsp", "cwd", "fromFrame"]);
        if (params.verify !== undefined && typeof params.verify !== "string") {
          throw new ToolCallValidationError("write verify must be a shell command string.", { received: params.verify });
        }
        if (params.lsp !== undefined && typeof params.lsp !== "boolean") {
          throw new ToolCallValidationError("write lsp must be a boolean.", { received: params.lsp });
        }
        if (params.cwd !== undefined) {
          if (typeof params.cwd !== "string" || !params.cwd.trim()) {
            throw new ToolCallValidationError("write cwd must be a non-empty directory path string.", { received: params.cwd });
          }
          effectiveCwd = resolveToolCwd(ctx.cwd, params.cwd.trim(), ctx).effectiveCwd;
          if (!existsSync(effectiveCwd) || !statSync(effectiveCwd).isDirectory()) {
            throw new ToolCallValidationError(`write cwd does not exist or is not a directory: ${params.cwd}`, { received: params.cwd });
          }
        }
        if (params.files !== undefined) {
          if (!Array.isArray(params.files) || params.files.length === 0) {
            throw new ToolCallValidationError("write files must be a non-empty array of { path, content, overwrite? } objects.", { received: params.files });
          }
          if (params.path !== undefined || params.content !== undefined || params.fromFrame !== undefined) {
            throw new ToolCallValidationError("write accepts either single-file (path + content) or multi-file (files[]), not both.", { received: { path: params.path, filesCount: params.files.length } });
          }
          if (params.files.length > 120) {
            throw new ToolCallValidationError(`write files accepts at most 120 files per batch (got ${params.files.length}).`, { received: params.files.length });
          }
          const seenCanon = new Set<string>();
          batchItems = [];
          for (let i = 0; i < params.files.length; i++) {
            const item = params.files[i];
            if (!item || typeof item !== "object" || Array.isArray(item)) {
              throw new ToolCallValidationError(`write files[${i}] must be an object with { path, content }.`, { received: item });
            }
            if (typeof item.path !== "string" || !item.path.trim()) {
              throw new ToolCallValidationError(`write files[${i}].path is required and must be non-empty.`, { received: item.path });
            }
            if (typeof item.content !== "string") {
              throw new ToolCallValidationError(`write files[${i}].content must be a string.`, { received: typeof item.content });
            }
            if (item.overwrite !== undefined && typeof item.overwrite !== "boolean") {
              throw new ToolCallValidationError(`write files[${i}].overwrite must be a boolean.`, { received: item.overwrite });
            }
            if (item.content.includes("\u0000")) {
              throw new ToolCallValidationError(`Write refused: ${item.path} looks like binary content.`, { received: item.path });
            }
            const effectiveOverwrite = item.overwrite ?? (typeof params.overwrite === "boolean" ? params.overwrite : false);
            const absTarget = resolve(effectiveCwd, expandTilde(item.path.trim()));
            const canonTarget = canonicalMutationPath(absTarget);
            if (seenCanon.has(canonTarget)) {
              throw new ToolCallValidationError(`Write refused: duplicate target path in batch (${item.path}). No files were written.`, { received: item.path });
            }
            seenCanon.add(canonTarget);
            if (existsSync(absTarget)) {
              const st = statSync(absTarget);
              if (st.isDirectory()) {
                throw new ToolCallValidationError(`Write refused: ${item.path} is a directory, not a file. No files were written.`, { received: item.path });
              }
              if (!effectiveOverwrite) {
                throw new ToolCallValidationError(`Write refused: ${item.path} already exists (atomic batch preflight — 0 files written). Pass overwrite:true on that file to replace it.`, { received: item.path });
              }
            }
            batchItems.push({ path: item.path.trim(), content: item.content, overwrite: effectiveOverwrite });
          }
        } else {
          if (typeof params?.path !== "string" || !params.path.trim()) throw new ToolCallValidationError("write path (or files[]) is required and must be non-empty.", { received: params?.path });
          if (params.overwrite !== undefined && typeof params.overwrite !== "boolean") throw new ToolCallValidationError("write overwrite must be a boolean (true to replace existing, false or omitted to create only).", { received: params.overwrite, guidance: ["Use overwrite:false or omit overwrite when creating a new file; use overwrite:true only for an intentional whole-file replacement."] });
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
        }
      } catch (error) {
        const invalid = boundedInvalidToolCallResult("write", asToolCallValidationError(error, { accepted: ["create: {path:'new/file.ts', content:'complete content'}", "replace: {path:'existing.ts', content:'complete content', overwrite:true}", "batch: {files:[{path:'src/a.rs', content:'...'}, {path:'src/b.rs', content:'...'}], verify:'cargo check'}"], received: params }));
        return { ...invalid, structuredContent: structuredWriteError(invalid.content[0].text, validationIssue(invalid)) };
      }
      const writeSessionId = resolveSeenSessionId(ctx);
      let result: Awaited<ReturnType<typeof executeWrite>>;
      let writtenPayloads: Array<{ path: string; content: string }> = [];
      try {
        if (batchItems) {
          const subResults: Array<Awaited<ReturnType<typeof executeWrite>>> = [];
          for (const item of batchItems) {
            const sub = await executeWrite({
              cwd: effectiveCwd,
              path: item.path,
              content: item.content,
              overwrite: item.overwrite,
              signal,
              sessionId: writeSessionId,
            });
            subResults.push(sub);
            writtenPayloads.push({ path: item.path, content: item.content });
          }
          const allFiles = subResults.flatMap(r => r.details.files);
          const allChanged = subResults.flatMap(r => r.details.changedPaths);
          const allRefresh = subResults.flatMap(r => r.details.refreshPaths);
          const allResiduals = subResults.flatMap(r => r.details.residuals);
          const anyError = subResults.some(r => r.details.status === "error");
          const anyPartial = subResults.some(r => r.details.status === "partial");
          const combinedStatus = anyError ? (allChanged.length > 0 ? "partial" : "error") : anyPartial ? "partial" : "success";
          result = {
            text: subResults.map(r => r.text).join("\n\n"),
            details: {
              schemaVersion: 1,
              status: combinedStatus,
              files: allFiles,
              changedPaths: allChanged,
              refreshPaths: allRefresh,
              residuals: allResiduals,
              retry: { available: false, count: 0 },
            },
          };
        } else {
          result = await executeWrite({ cwd: effectiveCwd, path: params.path, content: params.content, overwrite: params.overwrite, signal, sessionId: writeSessionId });
          writtenPayloads = [{ path: params.path, content: params.content }];
        }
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
        const primaryPath = batchItems ? batchItems[0]!.path : params.path;
        try {
          const writeRoot = detectProjectRoot(effectiveCwd).root;
          const sp = peekSubtreePulseForSession(writeSessionId, resolve(effectiveCwd, primaryPath), writeRoot);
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
            targetPath: resolve(effectiveCwd, primaryPath),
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
          const receiptFiles = writtenPayloads.map((wp, idx) => {
            const landedFile = result.details.files[idx];
            return {
              path: wp.path,
              content: wp.content,
              ...(landedFile?.hash ? { contentHash: landedFile.hash } : {}),
            };
          });
          const receipt = evaluateDiffAttackSurfaceReceipt({
            cwd: effectiveCwd,
            files: receiptFiles,
            editedPaths: writtenPayloads.map(w => w.path),
            mode: "inline_edit",
          });
          if (receipt) {
            result.text = `${result.text}\n${receipt.text}`;
          }
        } catch {
          // Best-effort receipt never blocks or fails write.
        }
      }
      let lspClean: boolean | undefined;
      const allWritesSucceeded = result.details.status === "success"
        && result.details.files.length > 0
        && result.details.files.every(file => file.status === "landed" || file.status === "skipped");
      if (params.lsp === true && allWritesSucceeded && !signal?.aborted) {
        const lspTargets = result.details.files
          .filter(f => f.effect === "landed" && f.path)
          .map(f => resolve(effectiveCwd, f.path!));
        if (lspTargets.length > 0) {
          try {
            const lspRes = await validateLspPaths({
              cwd: effectiveCwd,
              root: effectiveCwd,
              paths: lspTargets,
              signal,
            });
            const errCount = lspRes.files.reduce(
              (sum, f) => sum + f.diagnostics.filter(d => (d.severity ?? 1) === 1).length,
              0,
            );
            const checkedFiles = lspRes.files.filter(f => f.status === "clean" || f.status === "diagnostics");
            lspClean = checkedFiles.length > 0 && errCount === 0 && lspRes.files.every(f => f.status === "clean" || f.status === "unsupported" || f.status === "skipped");
            const diagLines: string[] = [];
            for (const f of lspRes.files) {
              if (f.status === "diagnostics") {
                for (const d of f.diagnostics.slice(0, 6)) {
                  const ln = ((d.range as { start?: { line?: number } } | undefined)?.start?.line ?? 0) + 1;
                  diagLines.push(`  - ${f.path}:${ln}: ${d.message}`);
                }
              }
            }
            const lspSummary = errCount > 0
              ? `LSP: ${errCount} error(s) across ${lspRes.files.filter(f => f.status === "diagnostics").length} file(s)\n${diagLines.join("\n")}`
              : checkedFiles.length > 0
                ? `LSP: clean (${checkedFiles.length} file(s) checked)`
                : `LSP: ${lspRes.files[0]?.status ?? "unavailable"}${lspRes.files[0]?.note ? ` (${lspRes.files[0].note})` : ""}`;
            result.text = `${result.text}\n\n${lspSummary}`;
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            result.text = `${result.text}\n\nLSP: unavailable (${msg})`;
          }
        }
      }
      let verifyResult: EditVerifyResult | undefined;
      const verifyCmd = typeof params.verify === "string" ? params.verify.trim() : "";
      if (verifyCmd && allWritesSucceeded && !signal?.aborted) {
        verifyResult = await runEditVerifyCommand(verifyCmd, effectiveCwd, signal);
        const statusTag = verifyResult.ok
          ? "ok (exit 0)"
          : verifyResult.timedOut
            ? "timed out (>90s)"
            : `failed (exit ${verifyResult.exitCode ?? "null"})`;
        const boundedOut = boundVerifyOutput(verifyResult.output, verifyResult.ok);
        result.text = `${result.text}\n\nVerify (\`${verifyCmd}\`): ${statusTag}${boundedOut ? `\n${boundedOut}` : ""}`;
      }
      const activeWriteLab = findActiveLabForPath(effectiveCwd);
      if (activeWriteLab) {
        const landed = result.details.files.find(file => file.effect === "landed");
        if (landed) {
          result.text = `${formatLabReceiptTag(landed.path ?? (batchItems ? batchItems[0]!.path : params.path), landed.hash, activeWriteLab.branch)}\n${result.text}`;
        }
      }
      const finalWriteDetails = {
        ...result.details,
        ...(verifyResult ? { verify: verifyResult } : {}),
        ...(typeof lspClean === "boolean" ? { lspClean } : {}),
        ...(activeWriteLab ? { lab: { active: true, branch: activeWriteLab.branch, labRoot: activeWriteLab.labRoot, baseCwd: activeWriteLab.baseCwd } } : {}),
      };
      const structuredWrite = structuredWriteResult(result, { verify: verifyResult, lspClean });
      const finalStructuredWrite = activeWriteLab
        ? { ...structuredWrite, lab: { active: true, branch: activeWriteLab.branch, labRoot: activeWriteLab.labRoot, baseCwd: activeWriteLab.baseCwd } }
        : structuredWrite;
      return { content: [{ type: "text", text: result.text }], details: finalWriteDetails, structuredContent: finalStructuredWrite, isError: result.details.status === "error" };
    }
  });
}
