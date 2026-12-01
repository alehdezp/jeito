import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { expandTilde } from "../core/path-resolve.ts";
import { validateLspPaths, type LspFileResult, type LspProgress, type LspValidationResult } from "../core/lsp-validation.ts";
import { S } from "../core/schema.ts";
import { renderLspValidateCall, renderLspValidateResult } from "../core/tui-render.ts";
import { harnessEnvelope, referenceTokenCount } from "../core/harness-result.ts";
import { asToolCallValidationError, boundedInvalidToolCallResult, normalizedInteger, ToolCallValidationError, withToolCallNormalizations } from "../core/tool-call-contract.ts";
import { LSP_VALIDATE_OUTPUT_SCHEMA, structuredLspError, structuredLspResult, validationIssue } from "../core/structured-output.ts";
import { normalizeLspValidateArgs } from "../core/intent-normalizer.ts";

export const lspValidateParams = S.object({
  paths: S.union([S.string(), S.array(S.string())], "The files or folders to check. Point it at the files you just changed and the files that use them. A folder checks every file inside it; '.' checks the whole project. Prefer naming the files — smaller and faster. A scalar is normalized to a one-item array; explicit external paths are accepted."),
  root: S.string("Where the project lives, so the right language server is used. Defaults to the working directory; it is not a subtree filter and explicit paths may be outside it."),
  cwd: S.string("Optional working directory (alias for root, and base for resolving relative paths)."),
  limit: S.number("Most files to check in one call (1-100, default 100). A folder bigger than this reports the overflow instead of silently checking only some."),
  includeWarnings: S.boolean("true to also report warnings; default reports errors only."),
}, ["paths"]);

export function registerLspValidateTool(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "lsp_validate",
    label: "lsp_validate",
    renderShell: "self",
    renderCall: renderLspValidateCall,
    renderResult: renderLspValidateResult,
    description: "Run LSP diagnostics on the files you name and report what the language server finds — type errors, unresolved names, warnings — with each message and where it points. Use it right after a batch of edits, before you build or run, to catch mistakes cheaply without compiling. It checks files and never modifies or runs them. Example: lsp_validate({paths:['src/tools/write.ts']}).",
    promptGuidelines: ["Read the per-file verdict. Clean means the language server found nothing wrong in that file — and nothing more. Diagnostics means it found errors, and it lists each message and where it points. Unconfirmed, Unsupported, Skipped, or Unavailable all mean not verified: treat those files as unchecked, never as clean. A single-file check belongs inside edit (CHECK LSP); run lsp_validate after a batch of edits."],
    parameters: lspValidateParams,
    outputSchema: LSP_VALIDATE_OUTPUT_SCHEMA as any,
    prepareArguments(args: unknown) { return normalizeLspValidateArgs(args) as any; },
    async execute(_toolCallId, rawParams: any, signal, onUpdate, ctx) {
      const normalizations: string[] = [];
      let params: any = rawParams;
      let paths: string[];
      let limit: number;
      let includeWarnings: boolean;
      let effectiveCwd = ctx.cwd;
      try {
        const hadScalarPaths = typeof rawParams?.paths === "string";
        params = normalizeLspValidateArgs(rawParams);
        if (params.cwd !== undefined) {
          if (typeof params.cwd !== "string" || !params.cwd.trim()) {
            throw new ToolCallValidationError("lsp_validate cwd must be a non-empty directory path string.", { received: params.cwd });
          }
          effectiveCwd = resolve(ctx.cwd, expandTilde(params.cwd.trim()));
          if (!existsSync(effectiveCwd) || !statSync(effectiveCwd).isDirectory()) {
            throw new ToolCallValidationError(`lsp_validate cwd does not exist or is not a directory: ${params.cwd}`, { received: params.cwd });
          }
        }
        const authored = typeof params.paths === "string" ? [params.paths] : Array.isArray(params.paths) ? params.paths : [];
        if (hadScalarPaths || typeof params.paths === "string") normalizations.push("scalar paths → one-item paths array");
        const trimmed: string[] = authored.map((item: unknown) => String(item).trim()).filter((item: string) => item.length > 0);
        paths = [...new Set(trimmed)];
        if (paths.length !== trimmed.length) normalizations.push("removed duplicate paths");
        if (!paths.length) throw new ToolCallValidationError("lsp_validate requires at least one non-empty file or directory path.", { received: params.paths });
        limit = normalizedInteger(params.limit, "lsp_validate limit", 100, 1, 100, normalizations);
        if (params.includeWarnings !== undefined && typeof params.includeWarnings !== "boolean") throw new ToolCallValidationError("lsp_validate includeWarnings must be boolean.", { received: params.includeWarnings });
        includeWarnings = params.includeWarnings === true;
      } catch (error) {
        const invalid = boundedInvalidToolCallResult("lsp_validate", asToolCallValidationError(error, {
          accepted: ["focused files: {paths:['src/a.ts','src/b.ts']}", "bounded directory: {paths:['src/tools'], limit:100}", "explicit broad check: {paths:['.']}"],
          guidance: ["Validate coherent edited files or direct consumers; use '.' only when project-wide semantic readiness is the claim.", "Use includeWarnings:true only when severity 2 warnings matter."],
          received: params,
        }));
        return { ...invalid, structuredContent: structuredLspError(validationIssue(invalid)) };
      }
      const progress = (event: LspProgress) => onUpdate?.({ content: [{ type: "text", text: renderProgress(event) }], details: { progress: event } });
      let result: LspValidationResult;
      try {
        result = await validateLspPaths({ cwd: effectiveCwd, paths, root: params.root ?? (params.cwd ? effectiveCwd : undefined), limit, includeWarnings, signal, onProgress: progress });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        const full = `LSP validation could not start.\nReason: ${reason}\nNo file was reported clean.`;
        const shownReason = referenceTokenCount(full) <= 4_000 ? reason : "[reason omitted: exceeds reply budget; no file verdict was produced]";
        return {
          content: [{ type: "text" as const, text: `LSP validation could not start.\nReason: ${shownReason}\nNo file was reported clean.` }],
          details: { failure: { kind: "lsp-start-failure", reason: shownReason }, envelope: harnessEnvelope({ status: "error", summary: "LSP validation did not start.", next_actions: ["Correct an invalid root/path or narrow an over-limit directory; investigate a server/start failure before another validation."], artifacts: [], diagnostics: [shownReason] }) },
          structuredContent: structuredLspError(shownReason),
        };
      }
      const reply = withToolCallNormalizations({ content: [{ type: "text" as const, text: result.text }], details: { root: result.root, files: result.files, envelope: result.envelope } }, normalizations);
      if (referenceTokenCount(reply.content[0].text) > 4_000) reply.content[0].text = fitLspReply(result.files, normalizations);
      return { ...reply, structuredContent: structuredLspResult(result.files, result.envelope?.status) };
    },
  });
}

function renderProgress(progress: LspProgress): string {
  if (progress.phase === "detecting") return `LSP validation: detecting or installing configured primary servers for ${progress.total} requested ${progress.total === 1 ? "entry" : "entries"}.`;
  if (progress.phase === "warming") return `LSP validation: warming primary servers (${progress.completed}/${progress.total}).`;
  return `LSP validation: checking files (${progress.completed}/${progress.total}).`;
}

/** The core owns the verdicts; only this public boundary can budget the complete returned text. */
function fitLspReply(files: LspFileResult[], normalizations: string[]): string {
  const totalDiagnostics = files.reduce((sum, file) => sum + file.diagnostics.length, 0);
  const statuses = ["diagnostics", "clean", "unconfirmed", "unsupported", "unavailable", "skipped"] as const;
  const verdicts = statuses.map(status => `${status}=${files.filter(file => file.status === status).length}`).join(" ");
  const suffix = normalizations.length ? `\n\nCall normalization: ${[...new Set(normalizations)].join("; ")}.` : "";
  const retry = files.some(file => file.status === "unconfirmed")
    ? "\nRetry guidance: do not rerun the unchanged validation. Change the diagnostic hypothesis, server/setup state, scope, or input; otherwise retain unconfirmed and use a distinct owning check."
    : "";
  const selected: Array<{ file: LspFileResult; header: string; diagnostics: string[] }> = [];
  let shownDiagnostics = 0;
  let messagesWithheld = 0;
  let notesWithheld = 0;
  const render = () => [
    "LSP validation (bounded reply):",
    `Verdicts for ${files.length} resolved files: ${verdicts}. These counts include files not displayed below.`,
    ...selected.flatMap(file => [file.header, ...file.diagnostics]),
    `Coverage: ${selected.length} files shown; ${files.length - selected.length} files omitted (individual paths/verdicts not displayed); ${shownDiagnostics} diagnostics shown; ${totalDiagnostics - shownDiagnostics} diagnostics omitted; ${messagesWithheld} diagnostic messages withheld; ${notesWithheld} notes withheld.`,
    files.length > selected.length || totalDiagnostics > shownDiagnostics
      ? "Next: select narrower paths if other files consume the reply budget; if one file or path alone cannot fit, use a distinct owning check."
      : "",
    messagesWithheld ? "A withheld message is indivisible; repeating the same file cannot reveal it through this reply." : "",
  ].filter(Boolean).join("\n") + retry + suffix;
  // Avoid tokenizing arbitrarily large source/error strings on each candidate.
  const fits = () => {
    const text = render();
    return text.length <= 64_000 && referenceTokenCount(text) <= 4_000;
  };

  // Reserve the per-file verdicts before optional notes or diagnostic bodies can
  // consume the budget; one long note must not hide smaller sibling paths.
  for (const file of files) {
    const status = file.status === "diagnostics" ? "Diagnostics" : file.status[0]!.toUpperCase() + file.status.slice(1);
    const entry = { file, header: `${status}: ${file.path}`, diagnostics: [] as string[] };
    selected.push(entry);
    if (!fits()) selected.pop();
  }
  for (const entry of selected) {
    if (!entry.file.note) continue;
    const header = entry.header;
    entry.header = `${header} — ${entry.file.note}`;
    if (fits()) continue;
    notesWithheld++;
    entry.header = `${header} — [note omitted: exceeds reply budget]`;
    if (!fits()) entry.header = header;
  }

  for (const file of files) {
    // Paths are indivisible. An omitted file never lends its diagnostics to another file.
    const entry = selected.find(item => item.file === file);
    if (!entry) continue;
    for (const diagnostic of file.diagnostics) {
      const location = diagnosticLocation(diagnostic.range);
      const prefix = `  severity ${diagnostic.severity ?? "?"}${location ? ` at ${location}` : ""}: `;
      entry.diagnostics.push(`${prefix}${diagnostic.message ?? "diagnostic"}`);
      shownDiagnostics++;
      if (fits()) continue;
      entry.diagnostics[entry.diagnostics.length - 1] = `${prefix}[message omitted: exceeds reply budget]`;
      messagesWithheld++;
      if (fits()) continue;
      entry.diagnostics.pop();
      shownDiagnostics--;
      messagesWithheld--;
    }
  }
  return render();
}

function diagnosticLocation(range: unknown): string | undefined {
  if (!range || typeof range !== "object") return undefined;
  const start = (range as { start?: { line?: unknown; character?: unknown } }).start;
  if (!start || !Number.isSafeInteger(start.line) || !Number.isSafeInteger(start.character)) return undefined;
  return `${Number(start.line) + 1}:${Number(start.character) + 1}`;
}
