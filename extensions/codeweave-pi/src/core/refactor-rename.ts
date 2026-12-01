// Atomic cross-file LSP `refactor.renameSymbol` backed by warm/on-demand `LspConnection`
// `textDocument/rename` (`WorkspaceEdit`), syntax-gated and applied atomically with full rollback.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { isInsideRoot } from "./doc-code-index.ts";
import { clearEdgesFooterShown, invalidateEdgesCache } from "./edges-footer.ts";
import { queryLspRename } from "./lsp-client.ts";
import { invalidateCorpusCache } from "./navigation-corpus-policy.ts";
import { canonicalExistingPath } from "./path-resolve.ts";
import { syncGraphPathsInBackground } from "./pi-nav-native.ts";
import { detectProjectRoot } from "./project-root.ts";
import { computeTag, snapshots } from "./snapshot-store.ts";
import { validateLandedSyntax } from "./syntax-validation.ts";
import { normalizeToLF, stripBom } from "./text-normalize.ts";

export interface LspPosition {
  line: number;
  character: number;
}

export interface LspTextEdit {
  range: { start: LspPosition; end: LspPosition };
  newText: string;
}

export interface LspWorkspaceEdit {
  changes?: Record<string, LspTextEdit[]>;
  documentChanges?: Array<{
    textDocument?: { uri: string; version?: number | null };
    edits?: LspTextEdit[];
    kind?: string;
  }>;
}

export interface RenameSymbolParams {
  cwd?: string;
  path: string;
  /** 1-based line number (matching read/grep/edit coordinates). */
  line: number;
  /** Optional 0-based UTF-16 column offset on `line`. Derived from `symbolName` if omitted. */
  character?: number;
  /** Optional symbol name to locate on `line` when `character` is omitted. */
  symbolName?: string;
  newName: string;
  dryRun?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Optional test/custom rename provider override. */
  renameProvider?: (
    filePath: string,
    line0: number,
    character0: number,
    newName: string,
    options?: { root?: string; timeoutMs?: number; signal?: AbortSignal },
  ) => Promise<LspWorkspaceEdit | null | undefined>;
}

export interface RenameSymbolFileSummary {
  path: string;
  edits: number;
  beforeHash: string;
  hash: string;
}

export interface RenameSymbolResult {
  ok: boolean;
  status: "success" | "error";
  dryRun?: boolean;
  files: RenameSymbolFileSummary[];
  totalEdits: number;
  text: string;
  error?: string;
}

function lineStartOffsets(text: string): number[] {
  const starts: number[] = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function posToOffset(text: string, starts: number[], pos: LspPosition): number {
  const lineIdx = Math.max(0, Math.min(pos.line, starts.length - 1));
  const lineStart = starts[lineIdx] ?? text.length;
  const nextStart = lineIdx + 1 < starts.length ? starts[lineIdx + 1]! - 1 : text.length;
  const lineEnd = nextStart > lineStart && text.charCodeAt(nextStart - 1) === 13 ? nextStart - 1 : nextStart;
  const clampedChar = Math.max(0, Math.min(pos.character, lineEnd - lineStart));
  return lineStart + clampedChar;
}

function applyTextEdits(text: string, edits: LspTextEdit[]): string {
  const starts = lineStartOffsets(text);
  const resolved = edits
    .map((edit, idx) => ({
      idx,
      start: posToOffset(text, starts, edit.range.start),
      end: posToOffset(text, starts, edit.range.end),
      newText: edit.newText,
    }))
    .sort((a, b) => b.start - a.start || b.end - a.end || b.idx - a.idx);

  let out = text;
  for (const e of resolved) {
    out = out.slice(0, e.start) + e.newText + out.slice(e.end);
  }
  return out;
}

function collectWorkspaceEdits(workspaceEdit: LspWorkspaceEdit): Map<string, LspTextEdit[]> {
  const byPath = new Map<string, LspTextEdit[]>();
  const add = (uri: string, edits: LspTextEdit[]) => {
    if (!uri || !Array.isArray(edits) || edits.length === 0) return;
    let absPath: string;
    try {
      absPath = uri.startsWith("file://") ? fileURLToPath(uri) : uri;
    } catch {
      return;
    }
    const existing = byPath.get(absPath) ?? [];
    existing.push(...edits);
    byPath.set(absPath, existing);
  };

  if (workspaceEdit.changes && typeof workspaceEdit.changes === "object") {
    for (const [uri, edits] of Object.entries(workspaceEdit.changes)) {
      if (Array.isArray(edits)) add(uri, edits);
    }
  }
  if (Array.isArray(workspaceEdit.documentChanges)) {
    for (const dc of workspaceEdit.documentChanges) {
      if (dc && typeof dc === "object" && dc.textDocument?.uri && Array.isArray(dc.edits)) {
        add(dc.textDocument.uri, dc.edits);
      }
    }
  }
  return byPath;
}

function resolveCharacterOnLine(lineText: string, character?: number, symbolName?: string): number {
  if (typeof character === "number" && Number.isFinite(character) && character >= 0) {
    return Math.trunc(character);
  }
  if (symbolName && symbolName.trim()) {
    const clean = symbolName.trim();
    const esc = clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const m = new RegExp(`(?<![A-Za-z0-9_$])${esc}(?![A-Za-z0-9_$])`).exec(lineText);
    if (m && typeof m.index === "number") return m.index;
    const rawIdx = lineText.indexOf(clean);
    if (rawIdx >= 0) return rawIdx;
  }
  const firstIdent = /[A-Za-z_$][A-Za-z0-9_$]*/.exec(lineText);
  return firstIdent?.index ?? 0;
}

export async function refactorRenameSymbol(params: RenameSymbolParams): Promise<RenameSymbolResult> {
  const effectiveCwd = resolve(params.cwd ?? process.cwd());
  const newName = String(params.newName ?? "").trim();
  if (!newName || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(newName)) {
    const error = `refactor.renameSymbol refused: invalid identifier newName ${JSON.stringify(params.newName)}.`;
    return { ok: false, status: "error", files: [], totalEdits: 0, text: error, error };
  }
  if (!params.path || !Number.isFinite(params.line) || params.line < 1) {
    const error = "refactor.renameSymbol requires valid 'path' and 1-based 'line' (>= 1).";
    return { ok: false, status: "error", files: [], totalEdits: 0, text: error, error };
  }

  const rawAbs = resolve(effectiveCwd, params.path);
  if (!existsSync(rawAbs)) {
    const error = `refactor.renameSymbol refused: file not found (${params.path}).`;
    return { ok: false, status: "error", files: [], totalEdits: 0, text: error, error };
  }
  const canonicalTarget = (() => { try { return canonicalExistingPath(rawAbs); } catch { return rawAbs; } })();
  const projectRoot = detectProjectRoot(canonicalTarget).root;
  const canonRoot = (() => { try { return canonicalExistingPath(projectRoot); } catch { return resolve(projectRoot); } })();

  const targetRaw = readFileSync(canonicalTarget, "utf8");
  const targetLines = normalizeToLF(stripBom(targetRaw).text).split("\n");
  const line0 = Math.trunc(params.line) - 1;
  if (line0 < 0 || line0 >= targetLines.length) {
    const error = `refactor.renameSymbol refused: line ${params.line} out of range (1..${targetLines.length}).`;
    return { ok: false, status: "error", files: [], totalEdits: 0, text: error, error };
  }
  const character0 = resolveCharacterOnLine(targetLines[line0]!, params.character, params.symbolName);

  const provider = params.renameProvider ?? queryLspRename;
  let workspaceEdit: LspWorkspaceEdit | null | undefined;
  try {
    workspaceEdit = await provider(canonicalTarget, line0, character0, newName, {
      root: canonRoot,
      timeoutMs: params.timeoutMs ?? 8_000,
      signal: params.signal,
    });
  } catch (err) {
    const error = `refactor.renameSymbol LSP error: ${err instanceof Error ? err.message : String(err)}`;
    return { ok: false, status: "error", files: [], totalEdits: 0, text: error, error };
  }

  if (!workspaceEdit || typeof workspaceEdit !== "object") {
    const error = `refactor.renameSymbol: LSP returned no rename edits for ${params.path}:${params.line}:${character0}.`;
    return { ok: false, status: "error", files: [], totalEdits: 0, text: error, error };
  }

  const editsByFile = collectWorkspaceEdits(workspaceEdit);
  if (editsByFile.size === 0) {
    const error = `refactor.renameSymbol: LSP returned an empty WorkspaceEdit for ${params.path}:${params.line}:${character0}.`;
    return { ok: false, status: "error", files: [], totalEdits: 0, text: error, error };
  }

  type PreparedRenameFile = {
    canonicalPath: string;
    displayPath: string;
    beforeBytes: Buffer;
    beforeHash: string;
    afterNormalized: string;
    afterBytes: Buffer;
    afterHash: string;
    editCount: number;
  };
  const prepared: PreparedRenameFile[] = [];

  for (const [rawFilePath, edits] of editsByFile.entries()) {
    if (!existsSync(rawFilePath)) {
      const error = `refactor.renameSymbol refused: target file missing on disk (${rawFilePath}); 0 files written.`;
      return { ok: false, status: "error", files: [], totalEdits: 0, text: error, error };
    }
    const canonFile = (() => { try { return canonicalExistingPath(rawFilePath); } catch { return resolve(rawFilePath); } })();
    if (!isInsideRoot(canonRoot, canonFile)) {
      const error = `refactor.renameSymbol refused: WorkspaceEdit targets path outside project root (${rawFilePath}); 0 files written.`;
      return { ok: false, status: "error", files: [], totalEdits: 0, text: error, error };
    }
    const beforeBytes = readFileSync(canonFile);
    const rawStr = beforeBytes.toString("utf8");
    const bomSplit = stripBom(rawStr);
    const hasCrlf = bomSplit.text.includes("\r\n");
    const beforeNormalized = normalizeToLF(bomSplit.text);
    const afterNormalized = applyTextEdits(beforeNormalized, edits);
    const persisted = `${bomSplit.bom}${hasCrlf ? afterNormalized.replace(/\n/g, "\r\n") : afterNormalized}`;
    const afterBytes = Buffer.from(persisted, "utf8");

    if (beforeNormalized !== afterNormalized) {
      const gate = await validateLandedSyntax({
        path: canonFile,
        before: beforeNormalized,
        after: afterNormalized,
        signal: params.signal,
        mode: "gate",
      }).catch(() => undefined);
      if (gate?.status === "worsened") {
        const error = `refactor.renameSymbol refused (syntax regression in ${relative(effectiveCwd, canonFile)}): ${gate.text}; 0 files written.`;
        return { ok: false, status: "error", files: [], totalEdits: 0, text: error, error };
      }
    }

    prepared.push({
      canonicalPath: canonFile,
      displayPath: relative(effectiveCwd, canonFile).replace(/\\/g, "/") || canonFile,
      beforeBytes,
      beforeHash: computeTag(beforeNormalized),
      afterNormalized,
      afterBytes,
      afterHash: computeTag(afterNormalized),
      editCount: edits.length,
    });
  }

  const summaries: RenameSymbolFileSummary[] = prepared.map(p => ({
    path: p.displayPath,
    edits: p.editCount,
    beforeHash: p.beforeHash,
    hash: p.afterHash,
  }));
  const totalEdits = prepared.reduce((acc, p) => acc + p.editCount, 0);

  if (params.dryRun) {
    const text = `[refactor.renameSymbol dryRun → ${newName}] ${prepared.length} file(s), ${totalEdits} edit(s) (0 disk writes):\n`
      + summaries.map(s => `  - [${s.path}#${s.beforeHash}→#${s.hash}] (${s.edits} edit(s))`).join("\n");
    return { ok: true, status: "success", dryRun: true, files: summaries, totalEdits, text };
  }

  // Atomic multi-file write with rollback on any error!
  const written: PreparedRenameFile[] = [];
  try {
    for (const file of prepared) {
      writeFileSync(file.canonicalPath, file.afterBytes);
      written.push(file);
    }
  } catch (err) {
    for (const prev of written.reverse()) {
      try { writeFileSync(prev.canonicalPath, prev.beforeBytes); } catch {}
    }
    const error = `refactor.renameSymbol failed and rolled back ${written.length} file(s): ${err instanceof Error ? err.message : String(err)}`;
    return { ok: false, status: "error", files: [], totalEdits: 0, text: error, error };
  }

  invalidateCorpusCache(effectiveCwd);
  invalidateEdgesCache(effectiveCwd);
  for (const file of prepared) {
    snapshots.record(file.canonicalPath, file.afterNormalized);
    invalidateCorpusCache(file.canonicalPath);
    invalidateEdgesCache(file.canonicalPath);
    clearEdgesFooterShown(file.canonicalPath);
  }
  syncGraphPathsInBackground(canonRoot, prepared.map(p => p.canonicalPath));

  const text = `[refactor.renameSymbol → ${newName}] Applied ${totalEdits} edit(s) across ${prepared.length} file(s):\n`
    + summaries.map(s => `  - [${s.path}#${s.hash}] (${s.edits} edit(s), was #${s.beforeHash})`).join("\n");
  return { ok: true, status: "success", files: summaries, totalEdits, text };
}
