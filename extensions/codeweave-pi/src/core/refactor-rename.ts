// Atomic cross-file LSP `refactor.renameSymbol` backed by warm/on-demand `LspConnection`
// `textDocument/rename` (`WorkspaceEdit`), syntax-gated and applied atomically with full rollback.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { isInsideRoot } from "./doc-code-index.ts";
import { clearEdgesFooterShown, findDirectImportersFast, invalidateEdgesCache } from "./edges-footer.ts";
import { graphCallers } from "./graph-primitives.ts";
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
  /** 1-based line number (matching read/grep/edit coordinates). Optional when `path` carries `::Symbol` or `symbolName` is supplied. */
  line?: number;
  /** Optional 0-based UTF-16 column offset on `line`. Derived from `symbolName` if omitted. */
  character?: number;
  /** Optional symbol name to locate on `line` when `character` is omitted. */
  symbolName?: string;
  /** Alias for `symbolName` (used when `path` is a bare file path without `::Symbol`). */
  symbol?: string;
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

const RENAME_SKIP_KEYWORDS = new Set([
  "export", "default", "declare", "abstract", "async", "function", "class", "interface",
  "type", "enum", "const", "let", "var", "public", "private", "protected", "static",
  "readonly", "override", "get", "set", "pub", "unsafe", "fn", "struct", "trait",
  "mod", "impl", "def", "func", "return", "await", "new", "from", "import", "as",
]);

function resolveCharacterOnLine(lineText: string, character?: number, symbolName?: string): number {
  if (typeof character === "number" && Number.isFinite(character) && character >= 0) {
    const explicit = Math.trunc(character);
    if (explicit > 0) {
      return explicit;
    }
    // Explicit `character: 0`: if col 0 lands on leading whitespace or a declaration/export keyword
    // (`export`, `async`, `default`, `function`, `class`, `const`, `let`, etc.), advance cleanly to the real identifier!
    const tokenAt0 = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(lineText)?.[0];
    if (tokenAt0 && !RENAME_SKIP_KEYWORDS.has(tokenAt0)) {
      return 0;
    }
  }
  if (symbolName && symbolName.trim()) {
    const clean = symbolName.trim();
    const esc = clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const m = new RegExp(`(?<![A-Za-z0-9_$])${esc}(?![A-Za-z0-9_$])`).exec(lineText);
    if (m && typeof m.index === "number") return m.index;
    const rawIdx = lineText.indexOf(clean);
    if (rawIdx >= 0) return rawIdx;
  }
  // Match explicit declaration identifier first (`export async function foo`, `class Bar`, `const baz =`, `def qux`, `pub fn run`)
  const declMatch = /\b(?:function\*?|class|interface|type|enum|const|let|var|struct|trait|fn|def|func)\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(lineText);
  if (declMatch?.[1] && typeof declMatch.index === "number") {
    const nameIdx = lineText.indexOf(declMatch[1], declMatch.index);
    if (nameIdx >= 0) return nameIdx;
  }
  // Otherwise pick the first non-keyword identifier on the line (skipping `export`, `async`, `default`, etc.)
  for (const m of lineText.matchAll(/[A-Za-z_$][A-Za-z0-9_$]*/g)) {
    if (m[0] && !RENAME_SKIP_KEYWORDS.has(m[0]) && typeof m.index === "number") {
      return m.index;
    }
  }
  const firstIdent = /[A-Za-z_$][A-Za-z0-9_$]*/.exec(lineText);
  return firstIdent?.index ?? 0;
}

function parseRenamePathAndSymbol(rawPath: string): { filePath: string; inlineSymbol?: string } {
  const trimmed = String(rawPath ?? "").trim();
  const dbl = trimmed.indexOf("::");
  if (dbl > 0) {
    const filePath = trimmed.slice(0, dbl).trim();
    const sym = trimmed.slice(dbl + 2).trim();
    if (filePath && sym) return { filePath, inlineSymbol: sym };
  }
  const single = /^(.+?\.[A-Za-z0-9]+):([A-Za-z_$][A-Za-z0-9_$.]*)$/.exec(trimmed);
  if (single?.[1] && single[2]) {
    return { filePath: single[1], inlineSymbol: single[2] };
  }
  return { filePath: trimmed };
}

function findSymbolLineInLines(lines: readonly string[], symbolName: string): number | undefined {
  const clean = symbolName.includes(".") ? symbolName.split(".").pop()! : symbolName;
  const esc = clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const declRe = new RegExp(`\\b(?:function\\*?|class|interface|type|enum|const|let|var|struct|trait|fn|def|func)\\s+${esc}\\b`);
  for (let i = 0; i < lines.length; i++) {
    if (declRe.test(lines[i]!)) return i + 1;
  }
  const wordRe = new RegExp(`(?<![A-Za-z0-9_$])${esc}(?![A-Za-z0-9_$])`);
  for (let i = 0; i < lines.length; i++) {
    if (wordRe.test(lines[i]!)) return i + 1;
  }
  return undefined;
}

export async function refactorRenameSymbol(params: RenameSymbolParams): Promise<RenameSymbolResult> {
  const rawCwd = resolve(params.cwd ?? process.cwd());
  const effectiveCwd = (() => { try { return existsSync(rawCwd) ? canonicalExistingPath(rawCwd) : rawCwd; } catch { return rawCwd; } })();
  const newName = String(params.newName ?? "").trim();
  if (!newName || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(newName)) {
    const error = `refactor.renameSymbol refused: invalid identifier newName ${JSON.stringify(params.newName)}.`;
    return { ok: false, status: "error", files: [], totalEdits: 0, text: error, error };
  }
  const parsedPath = parseRenamePathAndSymbol(params.path);
  const effectiveSymbolName = params.symbolName?.trim() || params.symbol?.trim() || parsedPath.inlineSymbol;
  if (!parsedPath.filePath || (!effectiveSymbolName && (!Number.isFinite(params.line) || (params.line ?? 0) < 1))) {
    const error = "refactor.renameSymbol requires valid 'path' and 1-based 'line' (>= 1) or 'path::Symbol'.";
    return { ok: false, status: "error", files: [], totalEdits: 0, text: error, error };
  }

  const rawAbs = resolve(effectiveCwd, parsedPath.filePath);
  if (!existsSync(rawAbs)) {
    const error = `refactor.renameSymbol refused: file not found (${parsedPath.filePath}).`;
    return { ok: false, status: "error", files: [], totalEdits: 0, text: error, error };
  }
  const canonicalTarget = (() => { try { return canonicalExistingPath(rawAbs); } catch { return rawAbs; } })();
  const projectRoot = detectProjectRoot(canonicalTarget).root;
  const canonRoot = (() => { try { return canonicalExistingPath(projectRoot); } catch { return resolve(projectRoot); } })();

  const targetRaw = readFileSync(canonicalTarget, "utf8");
  const targetLines = normalizeToLF(stripBom(targetRaw).text).split("\n");
  const resolvedLine1 = Number.isFinite(params.line) && (params.line ?? 0) >= 1
    ? Math.trunc(params.line!)
    : (effectiveSymbolName ? findSymbolLineInLines(targetLines, effectiveSymbolName) : undefined);
  if (!resolvedLine1 || resolvedLine1 < 1 || resolvedLine1 > targetLines.length) {
    const error = effectiveSymbolName
      ? `refactor.renameSymbol refused: symbol '${effectiveSymbolName}' not found in ${parsedPath.filePath}.`
      : `refactor.renameSymbol refused: line ${params.line} out of range (1..${targetLines.length}).`;
    return { ok: false, status: "error", files: [], totalEdits: 0, text: error, error };
  }
  const line0 = resolvedLine1 - 1;
  const character0 = resolveCharacterOnLine(targetLines[line0]!, params.character, effectiveSymbolName);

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
    const error = `refactor.renameSymbol: LSP returned no rename edits for ${parsedPath.filePath}:${resolvedLine1}:${character0}.`;
    return { ok: false, status: "error", files: [], totalEdits: 0, text: error, error };
  }

  const editsByFile = collectWorkspaceEdits(workspaceEdit);
  if (editsByFile.size === 0) {
    const error = `refactor.renameSymbol: LSP returned an empty WorkspaceEdit for ${parsedPath.filePath}:${resolvedLine1}:${character0}.`;
    return { ok: false, status: "error", files: [], totalEdits: 0, text: error, error };
  }

  // Cold tsserver project-load race & barrel re-export recovery:
  // When LSP edited <=1 file OR touched/is imported by a barrel file (`index.ts`/`index.tsx`/etc.),
  // transitively collect direct importers + 1-hop importers of barrel files via `didOpen`, wait ~250ms
  // for tsserver project graph readiness, and re-query `textDocument/rename` once so barrel consumers
  // (`import { foo } from "./index"`) are updated cleanly without leaving an `export { bar as foo }` alias!
  const isBarrelPath = (filePath: string): boolean => /^index\.(?:[cm]?[jt]sx?|d\.ts)$/i.test(basename(filePath));
  const touchedBarrel = [...editsByFile.keys()].some(isBarrelPath);
  const touchedHasAliasReexport = [...editsByFile.entries()].some(([filePath, fileEdits]) =>
    isBarrelPath(filePath) && fileEdits.some(e => /\bas\b/.test(e.newText)),
  );
  if (!params.renameProvider && (editsByFile.size <= 1 || touchedBarrel || touchedHasAliasReexport)) {
    const identAtCursor = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(targetLines[line0]!.slice(character0))?.[0] || effectiveSymbolName;
    const relTarget = relative(canonRoot, canonicalTarget).replace(/\\/g, "/");
    const externalCandidates = new Set<string>();
    const barrelFiles = new Set<string>();
    for (const editedPath of editsByFile.keys()) {
      if (isBarrelPath(editedPath)) {
        let canon = editedPath;
        try { if (existsSync(editedPath)) canon = canonicalExistingPath(editedPath); } catch {}
        barrelFiles.add(canon);
      }
    }
    try {
      const callersRes = identAtCursor && relTarget && !relTarget.startsWith("..")
        ? await graphCallers(`${relTarget}::${identAtCursor}`, { cwd: canonRoot, limit: 12, signal: params.signal }).catch(() => undefined)
        : undefined;
      for (const item of callersRes?.ok ? callersRes.items : []) {
        const abs = resolve(canonRoot, item.path);
        let canon = abs;
        try { if (existsSync(abs)) canon = canonicalExistingPath(abs); } catch {}
        if (canon !== canonicalTarget && existsSync(canon)) externalCandidates.add(canon);
        if (isBarrelPath(canon) && existsSync(canon)) barrelFiles.add(canon);
        if (externalCandidates.size >= 12) break;
      }
      const directImporters = findDirectImportersFast(canonRoot, canonicalTarget, canonRoot, { maxFiles: 12, excludeCanonical: canonicalTarget });
      for (const raw of directImporters) {
        if (externalCandidates.size >= 12) break;
        if (!raw) continue;
        const abs = resolve(canonRoot, raw);
        let canon = abs;
        try { if (existsSync(abs)) canon = canonicalExistingPath(abs); } catch {}
        if (canon !== canonicalTarget && existsSync(canon)) externalCandidates.add(canon);
        if (isBarrelPath(canon) && existsSync(canon)) barrelFiles.add(canon);
      }
      // Transitively collect 1-hop importers of every barrel file re-exporting this symbol!
      for (const barrelCanon of barrelFiles) {
        if (externalCandidates.size >= 12) break;
        const barrelDirect = findDirectImportersFast(canonRoot, barrelCanon, canonRoot, { maxFiles: 12, excludeCanonical: barrelCanon });
        for (const raw of barrelDirect) {
          if (externalCandidates.size >= 12) break;
          if (!raw) continue;
          const abs = resolve(canonRoot, raw);
          let canon = abs;
          try { if (existsSync(abs)) canon = canonicalExistingPath(abs); } catch {}
          if (canon !== canonicalTarget && canon !== barrelCanon && existsSync(canon)) {
            externalCandidates.add(canon);
          }
        }
        const relBarrel = relative(canonRoot, barrelCanon).replace(/\\/g, "/");
        if (relBarrel && !relBarrel.startsWith("..") && externalCandidates.size < 12) {
          const barrelCallers = await graphCallers(relBarrel, { cwd: canonRoot, limit: 12, signal: params.signal }).catch(() => undefined);
          for (const item of barrelCallers?.ok ? barrelCallers.items : []) {
            if (externalCandidates.size >= 12) break;
            const abs = resolve(canonRoot, item.path);
            let canon = abs;
            try { if (existsSync(abs)) canon = canonicalExistingPath(abs); } catch {}
            if (canon !== canonicalTarget && canon !== barrelCanon && existsSync(canon)) {
              externalCandidates.add(canon);
            }
          }
        }
      }
    } catch {}
    const existingEditedCanon = new Set<string>(
      [...editsByFile.keys()].map(p => {
        try { return existsSync(p) ? canonicalExistingPath(p) : p; } catch { return p; }
      }),
    );
    const hasUnloadedCandidate = [...externalCandidates].some(c => !existingEditedCanon.has(c));
    if (externalCandidates.size > 0 && (editsByFile.size <= 1 || hasUnloadedCandidate || touchedHasAliasReexport)) {
      try {
        const retryEdit = await queryLspRename(canonicalTarget, line0, character0, newName, {
          root: canonRoot,
          timeoutMs: params.timeoutMs ?? 8_000,
          signal: params.signal,
          preloadFiles: [...externalCandidates].slice(0, 12),
          settleMs: 250,
        });
        if (retryEdit && typeof retryEdit === "object") {
          const retryByFile = collectWorkspaceEdits(retryEdit);
          const retryRemovesAlias = touchedHasAliasReexport
            && ![...retryByFile.entries()].some(([filePath, fileEdits]) =>
              isBarrelPath(filePath) && fileEdits.some(e => /\bas\b/.test(e.newText)),
            );
          if (retryByFile.size > editsByFile.size || (retryByFile.size >= editsByFile.size && retryRemovesAlias)) {
            editsByFile.clear();
            for (const [k, v] of retryByFile.entries()) editsByFile.set(k, v);
          }
        }
      } catch {}
    }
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

    const relFromCwd = relative(effectiveCwd, canonFile).replace(/\\/g, "/");
    const relFromRoot = relative(canonRoot, canonFile).replace(/\\/g, "/");
    const safeDisplay = relFromCwd && !relFromCwd.startsWith("..")
      ? relFromCwd
      : (relFromRoot && !relFromRoot.startsWith("..") ? relFromRoot : canonFile);
    prepared.push({
      canonicalPath: canonFile,
      displayPath: safeDisplay,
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
