import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { canonicalExistingPath, displayPath, expandTilde } from "../core/path-resolve.ts";
import { resolveToolCwd } from "../core/path-resolve.ts";
import { findActiveLabForPath, getLabStatus, resolveLabSessionId } from "../core/lab-workspace.ts";
import { isSecretWorkspacePath } from "../core/redaction.ts";
import { computeDigest, snapshots } from "../core/snapshot-store.ts";
import { resolveSeenSessionId } from "../core/session-seen-ledger.ts";
import { normalizeToLF, splitLogicalLines, stripBom } from "../core/text-normalize.ts";
import { findDirectImportersFast, findSiblingTestFile, isTestLikePath } from "../core/edges-footer.ts";
import { graphCallers } from "../core/graph-primitives.ts";
import { detectProjectRoot } from "../core/project-root.ts";
import { validateLspPaths, type LspFileResult, type LspProgress, type LspValidationResult } from "../core/lsp-validation.ts";
import { S } from "../core/schema.ts";
import { renderLspValidateCall, renderLspValidateResult } from "../core/tui-render.ts";
import { harnessEnvelope, referenceTokenCount } from "../core/harness-result.ts";
import { asToolCallValidationError, boundedInvalidToolCallResult, normalizedInteger, ToolCallValidationError, withToolCallNormalizations } from "../core/tool-call-contract.ts";
import { LSP_VALIDATE_OUTPUT_SCHEMA, structuredLspError, structuredLspResult, validationIssue } from "../core/structured-output.ts";
import { normalizeLspValidateArgs } from "../core/intent-normalizer.ts";

const LSP_LEGACY_ROOT_SYM = Symbol.for("jeito.lsp.legacyRoot.v1");

export const lspValidateParams = S.object({
  paths: S.union([S.string(), S.array(S.string())], "Optional files or folders to check. When omitted or empty in a git repo, automatically discovers modified/untracked .ts/.tsx/.mts/.cts/.py/.rs/.go files via git status --porcelain PLUS up to 12 direct 1-hop workspace .ts/.tsx importers. A folder checks every file inside it; '.' checks the whole project. A scalar is normalized to a one-item array; explicit external paths are accepted."),
  cwd: S.string("Optional working directory for resolving relative paths and selecting the language server root (defaults to session cwd)."),
  limit: S.number("Most files to check in one call (1-100, default 100). A folder bigger than this reports the overflow instead of silently checking only some."),
  includeWarnings: S.boolean("true to also report warnings; default reports errors only."),
  changedOnly: S.boolean("true to intersect diagnostics against git diff HEAD added/modified line ranges (±2 context lines), separating new errors on changed lines from pre-existing errors outside the diff."),
}, []);

function normalizeLspValidateWithExtras(raw: unknown): unknown {
  const hasChangedOnly = Boolean(raw && typeof raw === "object" && !Array.isArray(raw) && "changedOnly" in (raw as Record<string, unknown>));
  const rawChangedOnly = hasChangedOnly ? (raw as Record<string, unknown>).changedOnly : undefined;
  const stripped = hasChangedOnly && raw && typeof raw === "object" && !Array.isArray(raw)
    ? (() => {
      const copy = { ...(raw as Record<string, unknown>) };
      delete copy.changedOnly;
      return copy;
    })()
    : raw;
  const norm = normalizeLspValidateArgs(stripped);
  if (hasChangedOnly && rawChangedOnly !== undefined && rawChangedOnly !== null && norm && typeof norm === "object" && !Array.isArray(norm)) {
    return { ...(norm as Record<string, unknown>), changedOnly: rawChangedOnly };
  }
  return norm;
}

export function registerLspValidateTool(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "lsp_validate",
    label: "lsp_validate",
    renderShell: "self",
    renderCall: renderLspValidateCall,
    renderResult: renderLspValidateResult,
    description: "Run LSP/compiler diagnostics on the files you name (or omit `paths` / pass `{}` to auto-validate modified/untracked .ts/.tsx/.mts/.cts/.py/.rs/.go files via git status + direct 1-hop .ts/.tsx importers; Rust `.rs` files run diff-scoped `cargo check`/`clippy` when `rust-analyzer` is absent or cold; Go `.go` files run `gopls` or fast package-scoped `go vet` fallback when `gopls` is absent) and report type errors, unresolved names, and warnings with exact locations. Pass `changedOnly: true` to separate new errors on git-changed lines from pre-existing errors outside your diff. Example: lsp_validate({}) or lsp_validate({paths:['pkg/engine.go'], changedOnly: true}).",
    promptGuidelines: ["Read the per-file verdict. Clean means the language server found nothing wrong in that file — and nothing more. Diagnostics means it found errors, and it lists each message and where it points. Unconfirmed, Unsupported, Skipped, or Unavailable all mean not verified: treat those files as unchecked, never as clean. A single-file check belongs inside edit (CHECK LSP); run lsp_validate after a batch of edits."],
    parameters: lspValidateParams,
    outputSchema: LSP_VALIDATE_OUTPUT_SCHEMA as any,
    prepareArguments(args: unknown) {
      const norm = normalizeLspValidateWithExtras(args) as any;
      if (norm && typeof norm === "object" && !Array.isArray(norm) && "root" in norm) {
        const legacyRoot = norm.root;
        delete norm.root;
        Object.defineProperty(norm, LSP_LEGACY_ROOT_SYM, { value: legacyRoot, enumerable: false, configurable: true });
      }
      return norm;
    },
    async execute(_toolCallId, rawParams: any, signal, onUpdate, ctx) {
      const normalizations: string[] = [];
      const stashedRoot = rawParams && typeof rawParams === "object" ? (rawParams as any)[LSP_LEGACY_ROOT_SYM] : undefined;
      const mergedRaw = stashedRoot !== undefined && rawParams && typeof rawParams === "object" && !("root" in rawParams)
        ? { ...rawParams, root: stashedRoot }
        : rawParams;
      let params: any = mergedRaw;
      let paths: string[];
      let limit: number;
      let includeWarnings: boolean;
      let changedOnly = false;
      let effectiveCwd = ctx.cwd;
      let activeLab = findActiveLabForPath(effectiveCwd);
      try {
        const hadScalarPaths = typeof mergedRaw?.paths === "string";
        params = normalizeLspValidateWithExtras(mergedRaw);
        if (params.cwd !== undefined) {
          if (typeof params.cwd !== "string" || !params.cwd.trim()) {
            throw new ToolCallValidationError("lsp_validate cwd must be a non-empty directory path string.", { received: params.cwd });
          }
          effectiveCwd = resolveToolCwd(ctx.cwd, params.cwd.trim(), ctx).effectiveCwd;
          if (!existsSync(effectiveCwd) || !statSync(effectiveCwd).isDirectory()) {
            throw new ToolCallValidationError(`lsp_validate cwd does not exist or is not a directory: ${params.cwd}`, { received: params.cwd });
          }
        }
        activeLab = findActiveLabForPath(effectiveCwd);
        const authored = typeof params.paths === "string" ? [params.paths] : Array.isArray(params.paths) ? params.paths : [];
        if (hadScalarPaths || typeof params.paths === "string") normalizations.push("scalar paths → one-item paths array");
        const trimmed: string[] = authored.map((item: unknown) => String(item).trim()).filter((item: string) => item.length > 0);
        paths = [...new Set(trimmed)];
        if (paths.length !== trimmed.length) normalizations.push("removed duplicate paths");
        if (!paths.length) {
          if (activeLab) {
            const labSt = getLabStatus({ baseCwd: activeLab.baseCwd, sessionId: resolveLabSessionId(ctx), branch: activeLab.branch });
            const labLspExts = /\.(?:ts|tsx|mts|cts|py|rs|go)$/i;
            const labChanged = [...labSt.modifiedFiles, ...labSt.createdFiles]
              .filter(f => labLspExts.test(f))
              .map(f => resolve(activeLab!.labRoot, f));
            if (labChanged.length > 0) {
              paths = labChanged;
              normalizations.push(`auto-discovered ${labChanged.length} @lab-modified .ts/.tsx/.py/.rs/.go file(s)`);
            } else if (rawParams?.paths === undefined || (Array.isArray(rawParams?.paths) && rawParams.paths.length === 0)) {
              const emptyText = "LSP validation (@lab): 0 modified or created .ts/.tsx/.mts/.cts/.py/.rs/.go files found in @lab.";
              return {
                content: [{ type: "text" as const, text: emptyText }],
                details: {
                  root: "@lab",
                  files: [],
                  autoDiscovered: true,
                  envelope: harnessEnvelope({ status: "success", summary: emptyText, next_actions: [], artifacts: [], diagnostics: [] }),
                },
                structuredContent: structuredLspResult([], "success"),
              };
            }
          }
        }
        if (!paths.length) {
          const auto = discoverGitModifiedLspFiles(effectiveCwd);
          if (auto.isGitRepo) {
            if (auto.files.length > 0) {
              const canonRoot = canonicalExistingPath(effectiveCwd);
              const sessionAuthored = snapshots
                .listSessionAuthored(resolveSeenSessionId(ctx))
                .filter(p =>
                  (p === canonRoot || p.startsWith(`${canonRoot}/`))
                  && AUTO_LSP_EXT_RE.test(p)
                  && existsSync(p)
                  && !isSecretWorkspacePath(p),
                );
              const useSessionScope = sessionAuthored.length > 0;
              const primaryFiles = useSessionScope ? sessionAuthored : auto.files;
              const skippedOutsideSession = useSessionScope
                ? auto.files.filter(f => !sessionAuthored.includes(f)).length
                : 0;
              const { importers, totalImporters } = await discoverDirectWorkspaceImporters(effectiveCwd, primaryFiles, signal);
              paths = [...primaryFiles, ...importers];
              const omittedImporters = Math.max(0, totalImporters - importers.length);
              const scopeTag = useSessionScope ? "session-authored" : "git-modified";
              const outsideNote = skippedOutsideSession > 0
                ? ` (skipped ${skippedOutsideSession} outside-session dirty git file(s) — pass explicit paths to check all)`
                : "";
              normalizations.push(
                importers.length > 0
                  ? (omittedImporters > 0
                      ? `auto-discovered ${primaryFiles.length} ${scopeTag} .ts/.tsx/.py/.rs/.go file(s) + ${importers.length}/${totalImporters} direct 1-hop importers checked; ${omittedImporters} omitted${outsideNote}`
                      : `auto-discovered ${primaryFiles.length} ${scopeTag} .ts/.tsx/.py/.rs/.go file(s) + ${importers.length} direct 1-hop importer(s)${outsideNote}`)
                  : `auto-discovered ${primaryFiles.length} ${scopeTag} .ts/.tsx/.py/.rs/.go file(s)${outsideNote}`,
              );
            } else if (rawParams?.paths === undefined || (Array.isArray(rawParams?.paths) && rawParams.paths.length === 0)) {
              const emptyText = "LSP validation: 0 modified or untracked .ts/.tsx/.mts/.cts/.py/.rs/.go files found via git status.";
              return {
                content: [{ type: "text" as const, text: emptyText }],
                details: {
                  root: params.root ?? effectiveCwd,
                  files: [],
                  autoDiscovered: true,
                  envelope: harnessEnvelope({ status: "success", summary: emptyText, next_actions: [], artifacts: [], diagnostics: [] }),
                },
                structuredContent: structuredLspResult([], "success"),
              };
            }
          } else if (rawParams?.paths === undefined || (Array.isArray(rawParams?.paths) && rawParams.paths.length === 0)) {
            const canonRoot = canonicalExistingPath(effectiveCwd);
            const lspCheckableExts = /\.(?:ts|tsx|mts|cts|js|mjs|cjs|py|rs|go)$/i;
            const sessionFiles = snapshots
              .listSessionAuthored(resolveSeenSessionId(ctx))
              .filter(p =>
                (p === canonRoot || p.startsWith(`${canonRoot}/`))
                && lspCheckableExts.test(p)
                && existsSync(p)
                && !isSecretWorkspacePath(p),
              )
              .slice(0, 100);
            if (sessionFiles.length > 0) {
              paths = sessionFiles;
              normalizations.push(`auto-discovered ${sessionFiles.length} session-touched code file(s) in non-git workspace`);
            } else {
              const emptyText = "LSP validation (non-git workspace): 0 session-touched code files found yet; pass explicit paths if needed.";
              return {
                content: [{ type: "text" as const, text: emptyText }],
                details: {
                  root: params.root ?? effectiveCwd,
                  files: [],
                  autoDiscovered: true,
                  envelope: harnessEnvelope({ status: "success", summary: emptyText, next_actions: [], artifacts: [], diagnostics: [] }),
                },
                structuredContent: structuredLspResult([], "success"),
              };
            }
          }
          if (!paths.length) {
            throw new ToolCallValidationError("lsp_validate requires at least one non-empty file or directory path.", { received: params.paths });
          }
        }
        limit = normalizedInteger(params.limit, "lsp_validate limit", 100, 1, 100, normalizations);
        if (params.includeWarnings !== undefined && typeof params.includeWarnings !== "boolean") throw new ToolCallValidationError("lsp_validate includeWarnings must be boolean.", { received: params.includeWarnings });
        includeWarnings = params.includeWarnings === true;
        if (params.changedOnly !== undefined && typeof params.changedOnly !== "boolean") throw new ToolCallValidationError("lsp_validate changedOnly must be boolean.", { received: params.changedOnly });
        changedOnly = params.changedOnly === true;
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
        result = await validateLspPaths({ cwd: effectiveCwd, paths, root: params.root ?? (params.cwd ? effectiveCwd : undefined), limit, includeWarnings, changedOnly, signal, onProgress: progress });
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
      const hydrated = hydrateUnfreshLspErrorFiles(effectiveCwd, result.files, 2, activeLab ? { labPrefix: true } : undefined);
      const displayResult = activeLab
        ? rewriteLabLspResult(result, effectiveCwd, activeLab.labRoot)
        : result;
      const combinedText = hydrated.blocks.length > 0
        ? `${displayResult.text}\n\n${hydrated.blocks.join("\n\n")}`
        : displayResult.text;
      const reply = withToolCallNormalizations(
        {
          content: [{ type: "text" as const, text: combinedText }],
          details: {
            root: activeLab ? "@lab" : displayResult.root,
            files: displayResult.files,
            envelope: displayResult.envelope,
            ...(hydrated.seen.length > 0 ? { seen: hydrated.seen } : {}),
          },
        },
        normalizations,
      );
      if (referenceTokenCount(reply.content[0].text) > 4_000) {
        const fittedBase = fitLspReply(displayResult.files, normalizations);
        const withHydrated = hydrated.blocks.length > 0 ? `${fittedBase}\n\n${hydrated.blocks.join("\n\n")}` : fittedBase;
        reply.content[0].text = referenceTokenCount(withHydrated) <= 4_000 ? withHydrated : fittedBase;
      }
      const structuredContent = structuredLspResult(
        displayResult.files,
        displayResult.envelope?.status,
        changedOnly || (displayResult.preExistingOutsideTouchedCount ?? 0) > 0
          ? {
              ...(changedOnly ? { changedOnly: true, preExistingErrors: displayResult.preExistingErrorCount ?? 0 } : {}),
              ...(displayResult.preExistingOutsideTouchedCount ? { preExistingOutsideTouched: displayResult.preExistingOutsideTouchedCount } : {}),
            }
          : undefined,
      );
      return {
        ...reply,
        structuredContent,
        ...(structuredContent.errors > 0 || structuredContent.status === "error" ? { isError: true } : {}),
      };
    },
  });
}

const LSP_HYDRATE_MAX_BYTES = 512 * 1024;
const LSP_HYDRATE_RADIUS = 3;

function extractFirstLspErrorLine(file: LspFileResult): number {
  const sorted = [...file.diagnostics].sort((a, b) => (a.severity ?? 9) - (b.severity ?? 9));
  for (const d of sorted) {
    const startLine = (d.range as { start?: { line?: unknown } } | undefined)?.start?.line;
    if (typeof startLine === "number" && Number.isFinite(startLine) && startLine >= 0) {
      return Math.trunc(startLine) + 1;
    }
    if (typeof (d as any).line === "number" && Number.isFinite((d as any).line) && (d as any).line >= 1) {
      return Math.trunc((d as any).line);
    }
  }
  return 1;
}

/**
 * Seed `[path#HASH]` in `SnapshotStore` + build `±3L` numbered excerpts for up to `maxFiles`
 * failing LSP files that are not currently fresh in `SnapshotStore`, so Turn+1 `edit` lands
 * without an extra `read`.
 */
export function hydrateUnfreshLspErrorFiles(
  cwd: string,
  files: readonly LspFileResult[],
  maxFiles = 2,
  opts?: { labPrefix?: boolean },
): {
  blocks: string[];
  seen: Array<{ path: string; canonicalPath: string; tag: string; digest: string; intervals: Array<{ start: number; end: number }> }>;
} {
  const blocks: string[] = [];
  const seen: Array<{ path: string; canonicalPath: string; tag: string; digest: string; intervals: Array<{ start: number; end: number }> }> = [];
  for (const file of files) {
    if (blocks.length >= maxFiles) break;
    if (file.status !== "diagnostics" || file.diagnostics.length === 0) continue;
    const hasError = file.diagnostics.some(d => d.severity === 1 || d.severity === undefined);
    if (!hasError) continue;
    const absPath = resolve(cwd, file.path);
    if (isSecretWorkspacePath(absPath) || !existsSync(absPath)) continue;
    let canonPath = absPath;
    try {
      const st = statSync(absPath);
      if (!st.isFile() || st.size === 0 || st.size > LSP_HYDRATE_MAX_BYTES) continue;
      canonPath = canonicalExistingPath(absPath);
      if (isSecretWorkspacePath(canonPath)) continue;
    } catch {
      continue;
    }
    try {
      const rawBuf = readFileSync(canonPath);
      let binary = false;
      const probe = Math.min(rawBuf.length, 4096);
      for (let i = 0; i < probe; i++) {
        if (rawBuf[i] === 0) { binary = true; break; }
      }
      if (binary) continue;
      const normalized = normalizeToLF(stripBom(rawBuf.toString("utf8")).text);
      const digest = computeDigest(normalized);
      const head = snapshots.head(canonPath);
      if (head && head.digest === digest) continue;

      const lines = splitLogicalLines(normalized).lines;
      if (lines.length === 0) continue;
      const errLine = Math.max(1, Math.min(lines.length, extractFirstLspErrorLine(file)));
      const start = Math.max(1, errLine - LSP_HYDRATE_RADIUS);
      const end = Math.min(lines.length, errLine + LSP_HYDRATE_RADIUS);
      const seenLines: number[] = [];
      const excerptLines: string[] = [];
      for (let ln = start; ln <= end; ln++) {
        seenLines.push(ln);
        excerptLines.push(`${ln}:${lines[ln - 1] ?? ""}`);
      }
      const snap = snapshots.record(canonPath, normalized, seenLines);
      const disp = displayPath(cwd, canonPath);
      const headerDisp = opts?.labPrefix ? `@lab: ${disp}` : disp;
      blocks.push(`[Hydrated · ${headerDisp}:${errLine}#${snap.tag}]\n${excerptLines.join("\n")}`);
      seen.push({
        path: disp,
        canonicalPath: canonPath,
        tag: snap.tag,
        digest: snap.digest,
        intervals: [{ start, end }],
      });
    } catch {
      // Best-effort hydration never breaks LSP diagnostics.
    }
  }
  return { blocks, seen };
}

function formatLspLabDisplayPath(
  effectiveCwd: string,
  labRoot: string,
  filePath: string,
): string {
  if (filePath.startsWith("@lab:")) return filePath;
  const resolved = isAbsolute(filePath) ? filePath : resolve(effectiveCwd, filePath);
  const fromCwd = displayPath(effectiveCwd, resolved);
  if (fromCwd && !fromCwd.startsWith("/") && !fromCwd.startsWith("..")) {
    return `@lab: ${fromCwd}`;
  }
  const fromLabRoot = displayPath(labRoot, resolved);
  if (fromLabRoot && !fromLabRoot.startsWith("/") && !fromLabRoot.startsWith("..")) {
    return `@lab: ${fromLabRoot}`;
  }
  return filePath;
}

function rewriteLabLspResult(
  result: LspValidationResult,
  effectiveCwd: string,
  labRoot: string,
): LspValidationResult {
  const pathMap = new Map<string, string>();
  const relMap = new Map<string, string>();
  const files = result.files.map((file) => {
    const formatted = formatLspLabDisplayPath(effectiveCwd, labRoot, file.path);
    if (formatted !== file.path) {
      pathMap.set(file.path, formatted);
      if (formatted.startsWith("@lab: ")) {
        const rel = formatted.slice("@lab: ".length);
        if (rel && !isAbsolute(rel)) relMap.set(rel, formatted);
      }
    }
    return formatted !== file.path ? { ...file, path: formatted } : file;
  });
  const entries = [...pathMap.entries()].sort((a, b) => b[0].length - a[0].length);
  const relEntries = [...relMap.entries()].sort((a, b) => b[0].length - a[0].length);
  const prefixes = [...new Set([result.root, effectiveCwd, labRoot])]
    .filter((p) => typeof p === "string" && p.length > 0)
    .sort((a, b) => b.length - a.length);
  const rewriteText = (input: string): string => {
    let out = input;
    for (const prefix of prefixes) {
      const withSlash = prefix.endsWith("/") ? prefix : `${prefix}/`;
      if (out.includes(withSlash)) {
        out = out.split(withSlash).join("@lab: ");
      }
    }
    for (const [raw, formatted] of entries) {
      if (!raw || formatted === raw || !isAbsolute(raw)) continue;
      out = out.split(raw).join(formatted);
    }
    for (const [rel, formatted] of relEntries) {
      const escaped = rel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      out = out.replace(new RegExp(`(?<!@lab:\\s|[/\\\\A-Za-z0-9_.-])${escaped}`, "g"), formatted);
    }
    return out;
  };
  const text = rewriteText(result.text);
  const envelope = result.envelope
    ? {
        ...result.envelope,
        diagnostics: (result.envelope.diagnostics ?? []).map((d) => rewriteText(d)),
      }
    : undefined;
  return {
    ...result,
    files,
    text,
    ...(envelope ? { envelope } : {}),
  };
}

function renderProgress(progress: LspProgress): string {
  if (progress.phase === "detecting") return `LSP validation: detecting or installing configured primary servers for ${progress.total} requested ${progress.total === 1 ? "entry" : "entries"}.`;
  if (progress.phase === "warming") return `LSP validation: warming primary servers (${progress.completed}/${progress.total}).`;
  return `LSP validation: checking files (${progress.completed}/${progress.total}).`;
}

/** The core owns the verdicts; only this public boundary can budget the complete returned text. */
function fitLspReply(files: LspFileResult[], normalizations: string[]): string {
  const totalDiagnostics = files.reduce((sum, file) => sum + file.diagnostics.length, 0);
  const statuses = ["diagnostics", "error", "clean", "unconfirmed", "unsupported", "unavailable", "skipped"] as const;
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

const AUTO_LSP_EXT_RE = /\.(?:ts|tsx|mts|cts|py|rs|go)$/i;
const AUTO_LSP_TS_IMPORTER_EXT_RE = /\.(?:ts|tsx|mts|cts)$/i;
const MAX_AUTO_LSP_DIRECT_IMPORTERS = 12;
const MAX_AUTO_LSP_DIRECT_TEST_IMPORTERS = 4;

async function discoverDirectWorkspaceImporters(
  cwd: string,
  modifiedFiles: string[],
  signal?: AbortSignal,
): Promise<{ importers: string[]; totalImporters: number }> {
  const tsModified = modifiedFiles.filter((f) => AUTO_LSP_TS_IMPORTER_EXT_RE.test(f));
  if (tsModified.length === 0) return { importers: [], totalImporters: 0 };
  const seen = new Set<string>();
  for (const f of modifiedFiles) {
    try { seen.add(canonicalExistingPath(f)); } catch {}
    seen.add(resolve(f));
  }
  const prodFound: string[] = [];
  const testFound: string[] = [];
  const tryAddCandidate = (rawPath: string, baseDir: string): "prod" | "test" | false => {
    const abs = resolve(baseDir, rawPath);
    if (!AUTO_LSP_TS_IMPORTER_EXT_RE.test(abs)) return false;
    try {
      if (!existsSync(abs) || !statSync(abs).isFile()) return false;
    } catch {
      return false;
    }
    let canon = abs;
    try { canon = canonicalExistingPath(abs); } catch {}
    if (seen.has(canon) || seen.has(abs)) return false;
    seen.add(canon);
    seen.add(abs);
    if (isTestLikePath(abs)) {
      testFound.push(abs);
      return "test";
    }
    prodFound.push(abs);
    return "prod";
  };

  for (const modFile of tsModified) {
    if (signal?.aborted) break;
    let canonMod = modFile;
    try { canonMod = canonicalExistingPath(modFile); } catch {}
    let projectRoot = cwd;
    try { projectRoot = canonicalExistingPath(detectProjectRoot(canonMod).root || cwd); } catch {}
    let foundProdForFile = 0;
    let foundTestForFile = 0;
    try {
      const siblingTest = findSiblingTestFile(cwd, canonMod, projectRoot);
      if (siblingTest && tryAddCandidate(siblingTest, cwd) === "test") foundTestForFile++;
    } catch {}
    try {
      const fastImporters = findDirectImportersFast(cwd, canonMod, projectRoot, { deadlineMs: 60, maxFiles: 800 });
      for (const rel of fastImporters) {
        const added = tryAddCandidate(rel, cwd);
        if (added === "prod") foundProdForFile++;
        else if (added === "test") foundTestForFile++;
      }
    } catch {}
    if ((foundProdForFile === 0 || foundTestForFile === 0) && !signal?.aborted) {
      try {
        const callers = await graphCallers(canonMod, {
          cwd,
          limit: 100,
          signal,
        });
        if (callers.ok && Array.isArray(callers.items)) {
          for (const item of callers.items) {
            tryAddCandidate(item.path, cwd);
          }
        }
      } catch {}
    }
  }
  const selectedTests = testFound.slice(0, MAX_AUTO_LSP_DIRECT_TEST_IMPORTERS);
  const prodSlots = Math.max(0, MAX_AUTO_LSP_DIRECT_IMPORTERS - selectedTests.length);
  const selectedProd = prodFound.slice(0, prodSlots);
  const selected = [...selectedProd, ...selectedTests];
  return {
    importers: selected,
    totalImporters: prodFound.length + testFound.length,
  };
}

function discoverGitModifiedLspFiles(cwd: string): { isGitRepo: boolean; files: string[] } {
  try {
    const top = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
    }).trim();
    if (!top) return { isGitRepo: false, files: [] };
    const raw = execFileSync("git", ["status", "--porcelain=v1", "-z", "-uall", "."], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    });
    const out: string[] = [];
    const seen = new Set<string>();
    const entries = raw.split("\0");
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      if (entry.length < 4) continue;
      const x = entry[0]!;
      const y = entry[1]!;
      const rel = entry.slice(3);
      // In `-z` mode, rename/copy entries emit a second NUL-terminated orig path token
      if (x === "R" || x === "C" || y === "R" || y === "C") i++;
      // Skip deleted files (working-tree deleted or staged deletion)
      if (y === "D" || (x === "D" && y === " ")) continue;
      if (!rel || !AUTO_LSP_EXT_RE.test(rel)) continue;
      const absFromTop = resolve(top, rel);
      const absFromCwd = resolve(cwd, rel);
      const abs = existsSync(absFromTop) ? absFromTop : absFromCwd;
      try {
        if (!existsSync(abs) || !statSync(abs).isFile()) continue;
      } catch {
        continue;
      }
      if (!seen.has(abs)) {
        seen.add(abs);
        out.push(abs);
      }
    }
    return { isGitRepo: true, files: out };
  } catch {
    return { isGitRepo: false, files: [] };
  }
}
