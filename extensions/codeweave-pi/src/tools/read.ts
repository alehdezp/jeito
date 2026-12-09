import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { callPiNav } from "../core/pi-nav-native.ts";
import { referenceTokenCount } from "../core/harness-result.ts";
import { createMarkdownFrontmatterExposureState, MARKDOWN_FRONTMATTER_BUDGET, type MarkdownFrontmatterExposureState } from "../core/markdown-frontmatter.ts";
import { formatNumberedLines, parseInlineReadGrepShorthand, READ_EXPLICIT_FULL_TOKENS, READ_TEXT_TOKENS, renderRead, renderReadBatch, renderReadGrep, splitPathSelector } from "../core/read-renderer.ts";
import { parseLineRanges } from "../core/source-selector.ts";
import { normalizeToLF, splitLogicalLines } from "../core/text-normalize.ts";
import { S } from "../core/schema.ts";
import { renderReadCall, renderReadResult } from "../core/tui-render.ts";
import { asToolCallValidationError, invalidToolCallResult, ToolCallValidationError } from "../core/tool-call-contract.ts";
import { READ_OUTPUT_SCHEMA, recordLastStructuredResult, structuredReadBatch, structuredReadError, structuredReadSingle, validationIssue, type StructuredReadEdges } from "../core/structured-output.ts";
import { attachGitHeadShiftNotice } from "../core/git-head-guard.ts";
import { detectProjectRoot } from "../core/project-root.ts";
import { formatReadEdgesFooter, hasShownCodemodeEdges, hasShownEdgesFooter, isAmbientEdgesEnabled, isTestLikePath, markCodemodeEdgesShown, markEdgesFooterShown, resolveReadEdges, type ReadEdgesData } from "../core/edges-footer.ts";
import { normalizeReadArgs } from "../core/intent-normalizer.ts";
import { buildCompactSymbolConnectedFooter, buildConnectedSlice, buildMonolithOutOfRangeCalleesFooter } from "../core/connected-slice.ts";
import { evaluateExpectation } from "../core/expect-check.ts";
import { getSessionSeenLedger, resolveSeenSessionId } from "../core/session-seen-ledger.ts";
import { isSecretWorkspacePath, redactText } from "../core/redaction.ts";
import { prewarmLspForFile } from "../core/lsp-validation.ts";
import { expandTilde } from "../core/path-resolve.ts";
import { resolveToolCwd } from "../core/path-resolve.ts";
import { snapshots } from "../core/snapshot-store.ts";
import { detectPrimaryDataCollection, parseDataSelector, parseJsonOrJsonl, projectDataSlice } from "../core/gcformat.ts";
import { primeSubfolderConventions } from "../core/subfolder-conventions.ts";
import { extractBlockSymbolInfo, resolveStructuralBlocks } from "../core/structural-block-resolver.ts";
import { computeDigest, computeTag } from "../core/snapshot-store.ts";
import { displayPath } from "../core/path-resolve.ts";
import { looksLikeFrameUri, resolveFrameRead } from "../core/frame-read.ts";
import { expandGlobFiles, hasGlobPattern } from "../core/walk.ts";

const SUITE_PLAYBOOKS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../docs/playbooks");
const SCRATCH_CELL_BRIDGE_KEY = Symbol.for("pi.jeito.scratchCellBridge.v1");
const SCRATCH_CELL_ID_RE = /^(?:cm|sh)-\d+$/i;

type PlaybookUriResolution =
  | { kind: "none" }
  | { kind: "error"; message: string; logicalPath: string; refused: boolean }
  | { kind: "resolved"; logicalPath: string; resolvedRequestPath: string; realTarget: string; realPlaybooksDir: string };

export function resolveJeitoPlaybookUri(rawPath: string): PlaybookUriResolution {
  const trimmed = String(rawPath ?? "").trim();
  if (!/^jeito:/i.test(trimmed)) return { kind: "none" };
  const m = /^jeito:playbooks\/(.+)$/i.exec(trimmed);
  if (!m) {
    return {
      kind: "error",
      logicalPath: trimmed,
      refused: true,
      message: `Read refused: unsupported jeito URI ${JSON.stringify(trimmed)} (expected jeito:playbooks/<name>.md).`,
    };
  }
  let rest = m[1]!;
  let grepSuffix = "";
  const grepIdx = rest.indexOf("?/");
  if (grepIdx > 0) {
    grepSuffix = rest.slice(grepIdx);
    rest = rest.slice(0, grepIdx);
  }
  let selectorSuffix = "";
  const dcIdx = rest.indexOf("::");
  if (dcIdx > 0) {
    selectorSuffix = rest.slice(dcIdx);
    rest = rest.slice(0, dcIdx);
  } else {
    const scMatch = /^([^:]+)(:(?:L?\d.*|full(?::raw)?|raw))$/i.exec(rest);
    if (scMatch) {
      rest = scMatch[1]!;
      selectorSuffix = scMatch[2]!;
    }
  }
  const rawName = rest.trim();
  const decodedCheck = (() => {
    try { return decodeURIComponent(rawName); } catch { return rawName; }
  })();
  if (
    !rawName
    || rawName.includes("\0")
    || rawName.includes("\\")
    || rawName.startsWith("/")
    || rawName.includes("..")
    || decodedCheck.includes("..")
    || decodedCheck.includes("\\")
    || decodedCheck.startsWith("/")
    || rawName.includes("/")
  ) {
    return {
      kind: "error",
      logicalPath: `jeito:playbooks/${rawName}`,
      refused: true,
      message: `Read refused: playbook URI escapes docs/playbooks boundary (${JSON.stringify(trimmed)}).`,
    };
  }
  const fileName = extname(rawName) ? rawName : `${rawName}.md`;
  const logicalPath = `jeito:playbooks/${fileName}`;
  let realPlaybooksDir: string;
  try {
    realPlaybooksDir = realpathSync(SUITE_PLAYBOOKS_DIR);
  } catch {
    return {
      kind: "error",
      logicalPath,
      refused: false,
      message: `Playbook not found: ${logicalPath}`,
    };
  }
  const candidate = resolve(realPlaybooksDir, fileName);
  if (!candidate.startsWith(`${realPlaybooksDir}${sep}`)) {
    return {
      kind: "error",
      logicalPath,
      refused: true,
      message: `Read refused: playbook URI escapes docs/playbooks boundary (${logicalPath}).`,
    };
  }
  if (!existsSync(candidate)) {
    return {
      kind: "error",
      logicalPath,
      refused: false,
      message: `Playbook not found: ${logicalPath}`,
    };
  }
  let realTarget: string;
  try {
    realTarget = realpathSync(candidate);
    const st = statSync(realTarget);
    if (!st.isFile()) {
      return { kind: "error", logicalPath, refused: true, message: `Read refused: playbook target is not a file (${logicalPath}).` };
    }
  } catch {
    return { kind: "error", logicalPath, refused: false, message: `Playbook not found: ${logicalPath}` };
  }
  if (realTarget !== realPlaybooksDir && !realTarget.startsWith(`${realPlaybooksDir}${sep}`)) {
    return {
      kind: "error",
      logicalPath,
      refused: true,
      message: `Read refused: playbook URI escapes docs/playbooks boundary (${logicalPath}).`,
    };
  }
  return {
    kind: "resolved",
    logicalPath,
    resolvedRequestPath: `${realTarget}${selectorSuffix}${grepSuffix}`,
    realTarget,
    realPlaybooksDir,
  };
}

function scrubPlaybookHostPath(text: string, resolved: Extract<PlaybookUriResolution, { kind: "resolved" }>): string {
  let out = text;
  if (out.includes(resolved.realTarget)) {
    out = out.split(resolved.realTarget).join(resolved.logicalPath);
  }
  if (out.includes(resolved.realPlaybooksDir)) {
    out = out.split(resolved.realPlaybooksDir).join("jeito:playbooks");
  }
  if (out.includes(SUITE_PLAYBOOKS_DIR)) {
    out = out.split(SUITE_PLAYBOOKS_DIR).join("jeito:playbooks");
  }
  return out;
}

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
      timeoutMs: 1_500,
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
const PATH_DESCRIPTION = "One file, with selectors after it:\n- :20..40 a line range (- also accepted) · :20+10 ten lines · :20- to the end · :-N last N lines (e.g. 'session.jsonl:-5', 'logs/app.log:-30', 'sa:scout:-15');\n- ::name or :name a function or class (single : and :: work identically for code symbols) · ::parent/heading#LEVEL a Markdown section (format below; a repeated heading resolves to its first occurrence, so use its line range for later ones);\n- ?/regex/ multi-hunk #HASH pre-edit slicer (e.g. 'big.ts?/CREATE TABLE/') returning merged ±context windows;\n- .json/.jsonl ShapeDigest v2 selectors like 'data.jsonl::rows:@r0..19' or 'data.json::items{id,status}:1..20' (giant thoughtSignature/base64 blobs >240 chars collapse automatically unless :raw is passed);\n- saved scratch cells 'cm-N' / 'sh-N' returning numbered lines with [cm-N#HASH] ready for edit;\n- logical suite playbooks via 'jeito:playbooks/<name>.md';\n- comma-separated chunks combine distant regions of the same file in one call;\n- bare path returns the complete numbered file (<=1,000 lines / <=45 KB) or a symbol outline with exact :start..end ranges (all numbered reads return [path#HASH] ready for edit; use :full whenever you want the complete numbered file);\n- :raw plain text (includes hash on workspace files, omitted on .cache/web/); alone for the whole file, or appended to selectors for selected text.\n\nTo read a Markdown section, the selector is the heading lowercased with words joined by '-', punctuation dropped, prefixed by its parent headings joined by '/', ending in #LEVEL where LEVEL is the heading depth (# = 1, ## = 2, ### = 3). So '## The plan proposed, not yet executed' under '# The plan' is ::the-plan/the-plan-proposed-not-yet-executed#2.\n\nImages come back as the picture. Large files return a map of the file with block anchors — follow the named range instead of re-reading.";

// DeepSeek requires function parameters to have a top-level object schema.
// Keep the path/paths exclusivity check in validateReadRequest() so providers
// that reject a root-level anyOf can still receive this tool definition.
export const readParams = {
  type: "object",
  properties: {
    path: S.string(PATH_DESCRIPTION.replace(
      "- :raw plain text",
      "- :skeleton (or ::skeleton) API & control-flow skeleton (imports summary + signatures, 1-line docs, key branches/returns/throws, exact :start..end anchors);\n- saved FrameStore / subagent handles read-only (no edit hash): 'sa:<slug>', 'sa:<slug>:20..65', 'sa:<slug>::part-2#2', 'ev_<id>::rows[status=error]{id,msg}', 'frame:<id>', 'web:<N>', 'sh:<id>';\n- :raw plain text",
    )),
    paths: {
      type: "array",
      minItems: 1,
      maxItems: 24,
      items: { type: "string", maxLength: 4096 },
      description: "Up to 24 files in one call under a shared 40 KB total-batch budget (files that fit arrive in full; overflow files degrade cleanly to compact structural outlines + exact :start..end continuation ranges so zero files are dropped). The comma form is the shortcut: 'a.ts:1..10,b.ts:2..8' packs several into one string and is expanded for you.",
    },
    symbols: S.array(S.string(), "Optional array of symbol names to read from path (e.g. { path: 'src/a.ts', symbols: ['fnA', 'ClassB.methodC'] }) without comma-splitting ambiguity."),
    grep: S.string("Optional regex/literal filter run strictly on the requested file(s) (1..24 files or saved frames; also supports inline shorthand 'big.ts?/CREATE TABLE/'). Returns merged ±context windows with enclosing AST headers, [path#HASH] on workspace files, and SnapshotStore edit authority."),
    context: S.number("Lines of surrounding context around each grep match (default 3, 0..20)."),
    tail: S.number("Optional positive integer N to read the last N lines of the file or frame with true 1-based line numbers (equivalent to :-N selector)."),
    full: S.boolean("When true, deliver the complete numbered file (equivalent to :full selector)."),
    cwd: S.string("Optional working directory to resolve relative paths against (defaults to session cwd)."),
    redactSecrets: S.boolean("When true, redact secret env values, Bearer tokens, and API-key-like strings from returned text/rawText."),
  },
  description: "Read one known file with path, or an ordered batch with paths. Both may be supplied and are merged into one batch.",
};
const SINGLE_COLON_SYMBOL_SUFFIX_RE = /:[A-Za-z_$][A-Za-z0-9_$.]*$/;

const DATA_FILE_EXT_RE = /\.(?:json|jsonl|ndjson)$/i;
const EXPLICIT_LINE_SELECTOR_RE = /^:(?:-\d+|L?\d+(?:\.\.L?\d+|[-+]L?\d*)?)(?:,(?:-\d+|L?\d+(?:\.\.L?\d+|[-+]L?\d*)?))*$/i;
const ANTI_BLOB_MIN_BYTES = 32 * 1024;
const ANTI_BLOB_MIN_ROWS = 20;
const ANTI_BLOB_MAX_BYTES = 25 * 1024 * 1024;

function formatBytesCompact(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

interface AntiBlobReadOutcome {
  kind: "handled";
  text: string;
  displayPath: string;
  canonicalPath: string;
  tag?: string;
  digest?: string;
  details: Record<string, unknown>;
  summarized: boolean;
}

interface AntiBlobPassthrough {
  kind: "passthrough";
  resolvedPath: string;
}

interface AntiBlobError {
  kind: "error";
  message: string;
  path: string;
  exists: boolean;
}

type AntiBlobResolution = AntiBlobReadOutcome | AntiBlobPassthrough | AntiBlobError;

function resolveAntiBlobRead(
  rawRequestPath: string,
  effectiveCwd: string,
  redactSecrets?: boolean,
  explicitFull?: boolean,
): AntiBlobResolution {
  if (explicitFull === true) return { kind: "passthrough", resolvedPath: rawRequestPath };
  const trimmed = rawRequestPath.trim();
  let work = trimmed;
  let isRaw = false;
  if (work.toLowerCase().endsWith("::raw")) {
    isRaw = true;
    work = work.slice(0, -5);
  } else if (work.toLowerCase().endsWith(":raw")) {
    isRaw = true;
    work = work.slice(0, -4);
  }
  const isFull = !isRaw && work.toLowerCase().endsWith(":full") && !work.toLowerCase().endsWith("::full");
  if (isRaw || isFull) return { kind: "passthrough", resolvedPath: rawRequestPath };
  if (/@chars=\d+(?:\.\.|-)\d+$/i.test(work)) return { kind: "passthrough", resolvedPath: rawRequestPath };

  let filePart = work;
  let selectorPart: string | undefined;
  const dcIdx = work.indexOf("::");
  if (dcIdx > 0) {
    const head = work.slice(0, dcIdx);
    if (!DATA_FILE_EXT_RE.test(head)) return { kind: "passthrough", resolvedPath: rawRequestPath };
    filePart = head;
    selectorPart = work.slice(dcIdx);
  } else {
    const scIdx = work.lastIndexOf(":");
    if (scIdx > 1 && EXPLICIT_LINE_SELECTOR_RE.test(work.slice(scIdx))) {
      return { kind: "passthrough", resolvedPath: rawRequestPath };
    } else if (scIdx > 1 && DATA_FILE_EXT_RE.test(work.slice(0, scIdx)) && parseDataSelector(work.slice(scIdx))) {
      filePart = work.slice(0, scIdx);
      selectorPart = work.slice(scIdx);
    } else if (!DATA_FILE_EXT_RE.test(work)) {
      return { kind: "passthrough", resolvedPath: rawRequestPath };
    }
  }

  if (isSecretWorkspacePath(filePart)) {
    return {
      kind: "error",
      message: `Read refused: cannot read secret/credential data file: ${filePart}`,
      path: filePart,
      exists: false,
    };
  }

  const absPath = isAbsolute(filePart) ? filePart : resolve(effectiveCwd, expandTilde(filePart));
  if (isSecretWorkspacePath(absPath) || !existsSync(absPath)) {
    return { kind: "passthrough", resolvedPath: rawRequestPath };
  }
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(absPath);
  } catch {
    return { kind: "passthrough", resolvedPath: rawRequestPath };
  }
  if (!st.isFile() || st.size > ANTI_BLOB_MAX_BYTES) {
    return { kind: "passthrough", resolvedPath: rawRequestPath };
  }
  const canonicalPath = (() => {
    try { return realpathSync(absPath); } catch { return absPath; }
  })();
  if (isSecretWorkspacePath(canonicalPath)) {
    return {
      kind: "error",
      message: `Read refused: cannot read secret/credential data file: ${filePart}`,
      path: filePart,
      exists: true,
    };
  }

  const ext = extname(absPath).toLowerCase();
  // Cross-Schema Heterogeneous JSON/JSONL Search (`read("hub-data.json::?X-Team")` or `::?/pattern/i`)
  if (selectorPart && selectorPart.startsWith("::?")) {
    const queryExpr = selectorPart.slice(3).trim();
    if (queryExpr.length > 0) {
      const rawText = readFileSync(absPath, "utf8");
      const parsed = parseJsonOrJsonl(rawText, ext);
      if (parsed.ok) {
        return buildHeterogeneousJsonSearchResult({
          filePart,
          canonicalPath,
          rawText,
          fileBytes: st.size,
          isJsonl: parsed.isJsonl,
          value: parsed.value,
          queryExpr,
          redactSecrets,
        });
      }
    }
  }
  const hasDataSelector = Boolean(selectorPart && parseDataSelector(selectorPart));
  const isJsonlExt = ext === ".jsonl" || ext === ".ndjson";
  if (!hasDataSelector && st.size < ANTI_BLOB_MIN_BYTES && !isJsonlExt) {
    return { kind: "passthrough", resolvedPath: rawRequestPath };
  }

  const rawText = readFileSync(absPath, "utf8");
  if (!hasDataSelector && st.size < ANTI_BLOB_MIN_BYTES && isJsonlExt) {
    // Trigger ShapeDigest v2 on >=200L .jsonl/.ndjson files even when <32KB!
    let lineCount = 0;
    for (let i = 0; i < rawText.length; i++) {
      if (rawText.charCodeAt(i) === 10) lineCount++;
    }
    if (rawText.length > 0 && rawText.charCodeAt(rawText.length - 1) !== 10) lineCount++;
    if (lineCount < 200) {
      return { kind: "passthrough", resolvedPath: rawRequestPath };
    }
  }
  const parsed = parseJsonOrJsonl(rawText, ext);
  if (!parsed.ok) return { kind: "passthrough", resolvedPath: rawRequestPath };

  const primary = detectPrimaryDataCollection(parsed.value);
  if (!hasDataSelector && (!primary || primary.rows.length < ANTI_BLOB_MIN_ROWS)) {
    return { kind: "passthrough", resolvedPath: rawRequestPath };
  }
  // Multi-section structured JSON objects (e.g. `{ meta, hubs, routes }` or OpenAPI / locale files with >=2 non-meta keys)
  // belong to the Structural JSON Key-Map Outline rather than hiding sibling keys behind one primary array preview.
  if (!hasDataSelector && !parsed.isJsonl && parsed.value && typeof parsed.value === "object" && !Array.isArray(parsed.value)) {
    const nonMetaKeys = Object.keys(parsed.value as Record<string, unknown>)
      .filter(k => !/^(?:meta|pagination|page|cursor|has_more|next_cursor|total|total_count|count|ok|status|version)$/i.test(k));
    if (nonMetaKeys.length >= 2) {
      return { kind: "passthrough", resolvedPath: rawRequestPath };
    }
  }

  const projection = projectDataSlice(parsed.value, selectorPart, { defaultPreviewRows: 5 });
  const snap = snapshots.record(canonicalPath, rawText);
  const hash = snap.tag;
  const fileDigest = snap.digest;
  const kindLabel = parsed.isJsonl ? "JSONL" : "JSON";
  const headerPath = hash ? `${filePart}#${hash}` : filePart;
  const header = `[${headerPath} · ${formatBytesCompact(st.size)} ${kindLabel} · ${projection.shownRows}/${projection.matchedRows} rows (of ${projection.totalRows})]`;
  const elidedNote = projection.elidedColumns.length > 0
    ? `Elided >200B columns: ${projection.elidedColumns.join(", ")} (name explicitly in {col} to include)`
    : "";
  const anomalyNote = projection.anomalyPreview && projection.anomalyPreview.length > 0
    ? (() => {
      const headCount = Math.max(0, projection.shownRows - projection.anomalyPreview!.length);
      const anomalyDesc = projection.anomalyPreview!
        .map((a) => `@r${a.rowIndex}: ${a.reasons.slice(0, 3).join(", ")}`)
        .join("; ");
      return `Preview: ${headCount} head (@r0..${Math.max(0, headCount - 1)}) + ${projection.anomalyPreview!.length} anomaly row${projection.anomalyPreview!.length === 1 ? "" : "s"} (${anomalyDesc})`;
    })()
    : "";
  const firstOutlierIdx = projection.anomalyPreview?.[0]?.rowIndex
    ?? projection.digest.anomalyRows?.[0]?.rowIndex;
  const sliceHint = firstOutlierIdx !== undefined
    ? `${filePart}::${projection.tableName}{col1,col2}:1..20 (1-based) or ${filePart}::${projection.tableName}:@r${firstOutlierIdx} (0-based @rN)`
    : `${filePart}::${projection.tableName}{col1,col2}:1..20 (1-based) or ${filePart}::${projection.tableName}:@r0..19 (0-based @rN)`;
  const escapeNote = `Escape: ${filePart}:1..80 or ${filePart}:full · Slice: ${sliceHint}`;

  const parts = [
    ...(projection.partialBanner ? [projection.partialBanner] : []),
    header,
    `Shape: ${projection.digest.compact}`,
    projection.gcf,
    ...(anomalyNote ? [anomalyNote] : []),
    ...(elidedNote ? [elidedNote] : []),
    escapeNote,
  ];
  let outText = parts.join("\n");
  if (redactSecrets) outText = redactText(outText);

  return {
    kind: "handled",
    text: outText,
    displayPath: filePart,
    canonicalPath,
    tag: hash,
    digest: fileDigest,
    details: {
      path: filePart,
      canonicalPath,
      tag: hash,
      fileDigest,
      antiBlob: true,
      digest: projection.digest,
      tableName: projection.tableName,
      totalRows: projection.totalRows,
      matchedRows: projection.matchedRows,
      shownRows: projection.shownRows,
      elidedColumns: projection.elidedColumns,
    },
    summarized: !hasDataSelector,
  };
}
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
      const isDataSelector = base.includes("::") && (base.includes("{") || base.includes("[") || base.includes("::?"));
      const isInlineGrep = /\?\/.+\/[ims]*$/.test(base);
      const hasSingleColonSym = !isDataSelector && !isInlineGrep && !/:(?:full|raw)$/i.test(base) && SINGLE_COLON_SYMBOL_SUFFIX_RE.test(base);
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

interface JsonSpanInfo {
  startLine: number;
  endLine: number;
}

/** O(N) line-tracking JSON span indexer mapping `jsonPath` (e.g. `scheduleDays[4].slots[2]`) -> 1-based `startLine..endLine`. */
function indexJsonValueLineSpans(rawText: string): Map<string, JsonSpanInfo> {
  const spans = new Map<string, JsonSpanInfo>();
  const len = rawText.length;
  let pos = 0;
  let line = 1;

  const skipWs = () => {
    while (pos < len) {
      const c = rawText.charCodeAt(pos);
      if (c === 10) { line++; pos++; }
      else if (c === 32 || c === 9 || c === 13) pos++;
      else break;
    }
  };

  const readString = (): string => {
    let out = "";
    pos++; // skip opening "
    while (pos < len) {
      const ch = rawText[pos]!;
      if (ch === "\\") {
        if (pos + 1 < len) {
          const nxt = rawText[pos + 1]!;
          if (nxt === "\n") line++;
          out += nxt === "n" ? "\n" : nxt === "t" ? "\t" : nxt === "r" ? "\r" : nxt;
          pos += 2;
          continue;
        }
        pos++;
        break;
      }
      if (ch === "\"") {
        pos++;
        break;
      }
      if (ch === "\n") line++;
      out += ch;
      pos++;
    }
    return out;
  };

  const formatKeyPath = (base: string, key: string): string => {
    const simple = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key);
    if (!base) return simple ? key : `[${JSON.stringify(key)}]`;
    return simple ? `${base}.${key}` : `${base}[${JSON.stringify(key)}]`;
  };

  const parseValue = (path: string, depth: number): void => {
    if (depth > 32) return;
    skipWs();
    if (pos >= len) return;
    const startLine = line;
    const ch = rawText[pos]!;
    if (ch === "{") {
      pos++;
      skipWs();
      if (pos < len && rawText[pos] === "}") {
        pos++;
        if (path) spans.set(path, { startLine, endLine: line });
        return;
      }
      while (pos < len) {
        skipWs();
        if (pos >= len || rawText[pos] !== "\"") break;
        const key = readString();
        skipWs();
        if (pos < len && rawText[pos] === ":") pos++;
        const childPath = formatKeyPath(path, key);
        parseValue(childPath, depth + 1);
        skipWs();
        if (pos < len && rawText[pos] === ",") { pos++; continue; }
        if (pos < len && rawText[pos] === "}") { pos++; break; }
        break;
      }
      if (path) spans.set(path, { startLine, endLine: line });
    } else if (ch === "[") {
      pos++;
      skipWs();
      if (pos < len && rawText[pos] === "]") {
        pos++;
        if (path) spans.set(path, { startLine, endLine: line });
        return;
      }
      let idx = 0;
      while (pos < len) {
        skipWs();
        const childPath = `${path}[${idx}]`;
        parseValue(childPath, depth + 1);
        idx++;
        skipWs();
        if (pos < len && rawText[pos] === ",") { pos++; continue; }
        if (pos < len && rawText[pos] === "]") { pos++; break; }
        break;
      }
      if (path) spans.set(path, { startLine, endLine: line });
    } else if (ch === "\"") {
      readString();
      if (path) spans.set(path, { startLine, endLine: line });
    } else {
      while (pos < len) {
        const c = rawText.charCodeAt(pos);
        if (c === 44 || c === 93 || c === 125 || c === 32 || c === 9 || c === 10 || c === 13) break;
        pos++;
      }
      if (path) spans.set(path, { startLine, endLine: line });
    }
  };

  try {
    parseValue("", 0);
  } catch {}
  return spans;
}

function compactJsonRecordPreview(record: unknown, maxChars = 280): string {
  try {
    const raw = JSON.stringify(record);
    if (!raw) return "";
    if (raw.length <= maxChars) return raw;
    if (record && typeof record === "object" && !Array.isArray(record)) {
      const entries = Object.entries(record as Record<string, unknown>);
      const parts: string[] = [];
      let budget = maxChars - 12;
      for (const [k, v] of entries) {
        let vStr = JSON.stringify(v);
        if (vStr && vStr.length > 70) vStr = `${vStr.slice(0, 67)}…`;
        const piece = `${JSON.stringify(k)}:${vStr}`;
        if (parts.length > 0 && budget - piece.length - 1 < 0) {
          parts.push(`…(+${entries.length - parts.length} keys)`);
          break;
        }
        parts.push(piece);
        budget -= piece.length + 1;
      }
      return `{${parts.join(",")}}`;
    }
    return `${raw.slice(0, maxChars - 1)}…`;
  } catch {
    return String(record).slice(0, maxChars);
  }
}

function buildHeterogeneousJsonSearchResult(params: {
  filePart: string;
  canonicalPath: string;
  rawText: string;
  fileBytes: number;
  isJsonl: boolean;
  value: unknown;
  queryExpr: string;
  redactSecrets?: boolean;
}): AntiBlobResolution {
  const { filePart, canonicalPath, rawText, fileBytes, isJsonl, value, queryExpr, redactSecrets } = params;
  const snap = snapshots.record(canonicalPath, rawText);
  const hash = snap.tag;
  const fileDigest = snap.digest;

  let matcher: (text: string) => boolean;
  const regexLiteral = /^\/(.+)\/([dgimsuvy]*)$/.exec(queryExpr);
  if (regexLiteral?.[1]) {
    try {
      const flags = regexLiteral[2] ? regexLiteral[2].replace(/[gy]/g, "") : "i";
      const re = new RegExp(regexLiteral[1], flags);
      matcher = (text: string) => re.test(text);
    } catch {
      const low = queryExpr.toLowerCase();
      matcher = (text: string) => text.toLowerCase().includes(low);
    }
  } else {
    const low = queryExpr.toLowerCase();
    matcher = (text: string) => text.toLowerCase().includes(low);
  }

  const spans = isJsonl ? new Map<string, JsonSpanInfo>() : indexJsonValueLineSpans(rawText);
  const formatKeyPath = (base: string, key: string): string => {
    const simple = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key);
    if (!base) return simple ? key : `[${JSON.stringify(key)}]`;
    return simple ? `${base}.${key}` : `${base}[${JSON.stringify(key)}]`;
  };

  interface JsonSearchHit {
    jsonPath: string;
    startLine: number;
    endLine: number;
    matchedFields: string[];
    record: unknown;
  }
  const hitsByRecordPath = new Map<string, JsonSearchHit>();
  const MAX_HITS = 25;

  const recordHit = (recordPath: string, recordVal: unknown, fieldPath: string, jsonlRowIdx?: number) => {
    const existing = hitsByRecordPath.get(recordPath);
    if (existing) {
      if (fieldPath && !existing.matchedFields.includes(fieldPath) && existing.matchedFields.length < 6) {
        existing.matchedFields.push(fieldPath);
      }
      return;
    }
    if (hitsByRecordPath.size >= MAX_HITS) return;
    const span = isJsonl && typeof jsonlRowIdx === "number"
      ? { startLine: jsonlRowIdx + 1, endLine: jsonlRowIdx + 1 }
      : (spans.get(recordPath) ?? spans.get(fieldPath) ?? { startLine: 1, endLine: 1 });
    hitsByRecordPath.set(recordPath, {
      jsonPath: recordPath || "$",
      startLine: span.startLine,
      endLine: span.endLine,
      matchedFields: fieldPath ? [fieldPath] : [],
      record: recordVal,
    });
  };

  const walk = (
    node: unknown,
    path: string,
    enclosingObjPath: string,
    enclosingObj: unknown,
    depth: number,
    jsonlRowIdx?: number,
  ) => {
    if (depth > 24 || hitsByRecordPath.size >= MAX_HITS * 2) return;
    if (node === null || node === undefined) return;
    if (typeof node === "string" || typeof node === "number" || typeof node === "boolean") {
      if (matcher(String(node))) {
        const recPath = enclosingObjPath || path;
        const recVal = enclosingObj !== undefined ? enclosingObj : node;
        const relField = enclosingObjPath && path.startsWith(`${enclosingObjPath}.`)
          ? path.slice(enclosingObjPath.length + 1)
          : path;
        recordHit(recPath, recVal, relField, jsonlRowIdx);
      }
      return;
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        const item = node[i];
        const childPath = `${path}[${i}]`;
        const rowIdx = isJsonl && depth === 0 ? i : jsonlRowIdx;
        if (item && typeof item === "object" && !Array.isArray(item)) {
          walk(item, childPath, childPath, item, depth + 1, rowIdx);
        } else {
          walk(item, childPath, enclosingObjPath, enclosingObj, depth + 1, rowIdx);
        }
      }
      return;
    }
    if (typeof node === "object") {
      const entries = Object.entries(node as Record<string, unknown>);
      const nextEncPath = path || enclosingObjPath;
      const nextEncObj = path ? node : enclosingObj;
      for (const [k, v] of entries) {
        const childPath = formatKeyPath(path, k);
        if (matcher(k)) {
          recordHit(nextEncPath || childPath, nextEncObj ?? node, k, jsonlRowIdx);
        }
        if (v && typeof v === "object" && !Array.isArray(v)) {
          walk(v, childPath, childPath, v, depth + 1, jsonlRowIdx);
        } else {
          walk(v, childPath, nextEncPath, nextEncObj, depth + 1, jsonlRowIdx);
        }
      }
    }
  };

  walk(value, isJsonl ? "rows" : "", "", undefined, 0);
  const matches = [...hitsByRecordPath.values()];
  const kindLabel = isJsonl ? "JSONL" : "JSON";
  const headerPath = hash ? `${filePart}#${hash}` : filePart;
  const lines: string[] = [
    `[${headerPath} · ${formatBytesCompact(fileBytes)} ${kindLabel} · ::?${queryExpr} · ${matches.length} match${matches.length === 1 ? "" : "es"}]`,
  ];
  if (matches.length === 0) {
    lines.push(`No JSON keys or values matched ${JSON.stringify(queryExpr)}.`);
  } else {
    const shown = matches.slice(0, 15);
    for (let i = 0; i < shown.length; i++) {
      const m = shown[i]!;
      const lineTag = m.endLine > m.startLine ? `L${m.startLine}..L${m.endLine}` : `L${m.startLine}`;
      const fieldsTag = m.matchedFields.length > 0 ? ` [matched: ${m.matchedFields.slice(0, 3).join(", ")}]` : "";
      lines.push(`${i + 1}. ${m.jsonPath} (${lineTag})${fieldsTag}`);
      lines.push(`   ${compactJsonRecordPreview(m.record, 280)}`);
    }
    if (matches.length > shown.length) {
      lines.push(`(+${matches.length - shown.length} more matches; narrow ::?term)`);
    }
    lines.push(`Edit/Inspect: read("${filePart}:${shown[0]!.startLine}..${shown[0]!.endLine}") · [${headerPath}] ready for edit`);
  }
  let outText = lines.join("\n");
  if (redactSecrets) outText = redactText(outText);
  return {
    kind: "handled",
    text: outText,
    displayPath: filePart,
    canonicalPath,
    tag: hash,
    digest: fileDigest,
    summarized: false,
    details: {
      path: filePart,
      canonicalPath,
      tag: hash,
      fileDigest,
      jsonSearch: {
        query: queryExpr,
        totalMatches: matches.length,
        matches: matches.slice(0, 15).map(m => ({
          jsonPath: m.jsonPath,
          startLine: m.startLine,
          endLine: m.endLine,
          matchedFields: m.matchedFields,
          record: m.record,
        })),
      },
    },
  };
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
    description: "Read files in 4 modes: line range (`path:1..40`), named symbol/section (`path::Symbol` or `path:Symbol`), multi-hunk regex `#HASH` pre-edit slicer (`path?/regex/`), or `.json`/`.jsonl` ShapeDigest v2 (`data.jsonl::rows:@r0..19`). Also resolves `jeito:playbooks/<name>.md` and images. For text files, a bare path returns numbered source when small enough (<=1,000 lines / <=45 KB), or a navigable summary. Numbered source with an edit hash is ready to edit. Single-symbol reads like read('src/a.ts::Symbol') automatically attach a compact [Connected] footer with 1-hop parameter/return types and top production callers. Example: read({paths:['src/a.ts::Symbol','docs/spec.md:1..40']}).",
    promptGuidelines: ["Combine several selectors of one file in a single call when the parts answer one question, and batch several files in one call when none of them changes what to read next — read one at a time when each read decides the next. docs_search returns the exact section selector; copy it instead of hand-building the slug. Use a returned selector correction or candidate when it matches the intended target."],
    parameters: readParams,
    outputSchema: READ_OUTPUT_SCHEMA as any,
    renderCall: renderReadCall,
    renderResult: renderReadResult,
    prepareArguments(args: unknown) {
      try {
        return normalizeReadWithExtras(args) as any;
      } catch {
        return args as any;
      }
    },
    async execute(toolCallId: string, rawParams: any, signal: AbortSignal | undefined, _onUpdate: any, ctx: any) {
      const ctxCallId = typeof (ctx as any)?.toolCallId === "string" ? (ctx as any).toolCallId : undefined;
      const inCodemode = Boolean(options.isCodemodeCall?.(toolCallId) || (ctxCallId && options.isCodemodeCall?.(ctxCallId)));
      let params: unknown = rawParams;
      let request: { path?: string; paths?: string[]; grep?: string; context?: number; connect?: boolean; fresh?: boolean; dedupe?: "session" | "none"; cwd?: string; redactSecrets?: boolean; expect?: string };
      try {
        params = normalizeReadWithExtras(rawParams);
        request = validateReadRequest(params);
      } catch (error) {
        const invalid = invalidToolCallResult("read", asToolCallValidationError(error, { accepted: ["{path:'src/file.ts:20..40'}", "{paths:['src/a.ts','src/b.ts:10..20']}", "{path:'src/file.ts::Symbol'}"], guidance: ["Supply path and/or paths."], received: params }));
        const reply = referenceTokenCount(invalid.content[0].text) <= 8_000 ? invalid : invalidToolCallResult("read", new ToolCallValidationError("The detailed diagnostic exceeds the 8,000-reference-token Read ceiling and was withheld.", { guidance: ["Use documented parameters with shorter paths; nothing ran."] }));
        return { ...reply, structuredContent: structuredReadError(validationIssue(reply)) };
      }
      const effectiveCwd = request.cwd ? resolveToolCwd(ctx.cwd, request.cwd, ctx).effectiveCwd : ctx.cwd;
      const branchEntries = ctx?.sessionManager?.getBranch?.();
      const seenSessionId = resolveSeenSessionId(ctx);
      const seenLedger = getSessionSeenLedger(seenSessionId);
      if (branchEntries) seenLedger.syncBranchCompressMarker(branchEntries);
      const activeTurn = seenLedger.advanceTurn(branchEntries);
      seenLedger.seedProjectContextConventions(effectiveCwd, detectProjectRoot(effectiveCwd).root);

      // Expand glob patterns (e.g. `src/tools/*.ts:skeleton`, `src/**/*.ts:1..20`) preserving selectors.
      const rawItemsForGlob = request.path !== undefined ? [request.path] : (request.paths ?? []);
      const globResult = await expandReadGlobEntries(effectiveCwd, rawItemsForGlob, signal);
      if (globResult.error) {
        const errReply = {
          isError: true,
          content: [{ type: "text" as const, text: globResult.error }],
          details: { exists: false, path: globResult.failedPattern ?? rawItemsForGlob[0], refused: false },
          structuredContent: structuredReadError(globResult.error, { exists: false, path: globResult.failedPattern ?? rawItemsForGlob[0], status: "error" }),
        };
        recordLastStructuredResult("read", rawParams, errReply.structuredContent, request);
        return errReply;
      }
      if (globResult.expanded) {
        if (globResult.entries.length === 1) {
          request.path = globResult.entries[0];
          delete request.paths;
        } else {
          request.paths = globResult.entries;
          delete request.path;
        }
      }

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
        const hasExactLocalFrameFile = !/[\\/]|\.\./.test(request.path) && existsSync(resolve(effectiveCwd, request.path));
        if (looksLikeFrameUri(request.path) && !hasExactLocalFrameFile) {
          const frameRes = resolveFrameRead({
            rawPath: request.path,
            cwd: effectiveCwd,
            sessionId: seenSessionId,
            grep: request.grep,
            context: request.context,
          });
          if (frameRes) {
            if (frameRes.kind === "not_found" || frameRes.kind === "error") {
              const errReply = {
                isError: true,
                content: [{ type: "text" as const, text: frameRes.text }],
                details: { exists: frameRes.kind !== "not_found", path: frameRes.displayPath, refused: Boolean(frameRes.refused), frame: true },
                structuredContent: structuredReadError(frameRes.text, {
                  exists: frameRes.kind !== "not_found",
                  path: frameRes.displayPath,
                  status: frameRes.refused ? "refused" : "error",
                }),
              };
              recordLastStructuredResult("read", rawParams, errReply.structuredContent, request);
              return errReply;
            }
            const finalText = request.redactSecrets ? redactText(frameRes.text) : frameRes.text;
            const structured = structuredReadSingle({
              text: finalText,
              rawText: frameRes.rawText,
              displayPath: frameRes.displayPath,
              lineCount: frameRes.lineCount,
              complete: frameRes.complete ?? true,
              summarized: frameRes.summarized ?? false,
            });
            const frameReply = {
              content: [{ type: "text" as const, text: finalText }],
              details: {
                ...(frameRes.details ?? {}),
                path: frameRes.displayPath,
                frame: true,
                readOnly: true,
                complete: frameRes.complete ?? true,
                summarized: frameRes.summarized ?? false,
              },
              structuredContent: structured,
            };
            recordLastStructuredResult("read", rawParams, structured, request);
            return frameReply;
          }
        }
        const parsedCellTarget = splitPathSelector(request.path);
        if (
          SCRATCH_CELL_ID_RE.test(parsedCellTarget.filePath)
          && !existsSync(resolve(effectiveCwd, parsedCellTarget.filePath))
        ) {
          const scratchBridge = (globalThis as Record<symbol, any>)[SCRATCH_CELL_BRIDGE_KEY];
          if (scratchBridge && typeof scratchBridge.readCell === "function") {
            const cellRes = scratchBridge.readCell(parsedCellTarget.filePath, ctx);
            if (!cellRes || !cellRes.ok) {
              const errMsg = cellRes?.error ?? `Scratch cell not found: ${parsedCellTarget.filePath}`;
              const errReply = {
                isError: true,
                content: [{ type: "text" as const, text: errMsg }],
                details: { exists: false, path: parsedCellTarget.filePath, scratchCell: true, refused: false },
                structuredContent: structuredReadError(errMsg, {
                  exists: false,
                  path: parsedCellTarget.filePath,
                  status: "error",
                }),
              };
              recordLastStructuredResult("read", rawParams, errReply.structuredContent, request);
              return errReply;
            }
            const normalizedCell = normalizeToLF(String(cellRes.code ?? ""));
            const cellLines = splitLogicalLines(normalizedCell).lines;
            let cellIntervals: Array<{ start: number; end: number }>;
            if (parsedCellTarget.selector) {
              try {
                cellIntervals = parseLineRanges(parsedCellTarget.selector, cellLines.length);
              } catch (selErr) {
                const errMsg = selErr instanceof Error ? selErr.message : String(selErr);
                const errReply = {
                  isError: true,
                  content: [{ type: "text" as const, text: errMsg }],
                  details: { exists: true, path: cellRes.id, scratchCell: true, refused: true },
                  structuredContent: structuredReadError(errMsg, {
                    exists: true,
                    path: cellRes.id,
                    status: "refused",
                  }),
                };
                recordLastStructuredResult("read", rawParams, errReply.structuredContent, request);
                return errReply;
              }
            } else {
              cellIntervals = cellLines.length ? [{ start: 1, end: cellLines.length }] : [];
            }
            const rawSlice = cellIntervals.map(iv => cellLines.slice(iv.start - 1, iv.end).join("\n")).join("\n");
            const safeRawSlice = request.redactSecrets ? redactText(rawSlice) : rawSlice;
            if (parsedCellTarget.raw) {
              const structured = structuredReadSingle({
                text: safeRawSlice,
                rawText: safeRawSlice,
                tag: cellRes.hash,
                displayPath: cellRes.id,
                raw: true,
                lineCount: cellLines.length,
                complete: true,
              });
              const reply = {
                content: [{ type: "text" as const, text: safeRawSlice }],
                details: {
                  tag: cellRes.hash,
                  path: cellRes.id,
                  scratchCell: true,
                  kind: cellRes.kind,
                  ...(cellRes.interpreter ? { interpreter: cellRes.interpreter } : {}),
                  raw: true,
                  complete: true,
                },
                structuredContent: structured,
              };
              recordLastStructuredResult("read", rawParams, structured, request);
              return reply;
            }
            const isTail = Boolean(parsedCellTarget.selector && /^-\d+$/.test(parsedCellTarget.selector.trim()));
            const tailNote = isTail && cellIntervals.length === 1
              ? `lines ${cellIntervals[0]!.start}..${cellIntervals[0]!.end} of ${cellLines.length}\n`
              : "";
            const numberedBody = cellIntervals
              .map(iv => formatNumberedLines(cellLines.slice(iv.start - 1, iv.end), iv.start))
              .join("\n…\n");
            const fullText = `[${cellRes.id}#${cellRes.hash}]\n${tailNote}${numberedBody}`;
            const finalText = request.redactSecrets ? redactText(fullText) : fullText;
            const structured = structuredReadSingle({
              text: finalText,
              rawText: safeRawSlice,
              tag: cellRes.hash,
              displayPath: cellRes.id,
              intervals: cellIntervals,
              lineCount: cellLines.length,
              complete: true,
            });
            const reply = {
              content: [{ type: "text" as const, text: finalText }],
              details: {
                tag: cellRes.hash,
                path: cellRes.id,
                scratchCell: true,
                kind: cellRes.kind,
                ...(cellRes.interpreter ? { interpreter: cellRes.interpreter } : {}),
                intervals: cellIntervals,
                complete: true,
              },
              structuredContent: structured,
            };
            recordLastStructuredResult("read", rawParams, structured, request);
            return reply;
          }
        }
        const playbookRes = resolveJeitoPlaybookUri(request.path);
        if (playbookRes.kind === "error") {
          const errReply = {
            isError: true,
            content: [{ type: "text" as const, text: playbookRes.message }],
            details: { exists: false, path: playbookRes.logicalPath, refused: playbookRes.refused },
            structuredContent: structuredReadError(playbookRes.message, {
              exists: false,
              path: playbookRes.logicalPath,
              status: playbookRes.refused ? "refused" : "error",
            }),
          };
          recordLastStructuredResult("read", rawParams, errReply.structuredContent, request);
          return errReply;
        }
        const effectiveRequestPath = playbookRes.kind === "resolved" ? playbookRes.resolvedRequestPath : request.path;
        const inlineSingle = parseInlineReadGrepShorthand(effectiveRequestPath);
        const effectiveSingleGrep = request.grep ?? inlineSingle.grep;
        if (effectiveSingleGrep !== undefined) {
          let grepPath = inlineSingle.path;
          let fuzzyPrefix = "";
          let grepResult: Awaited<ReturnType<typeof renderReadGrep>>;
          try {
            grepResult = await renderReadGrep({
              cwd: effectiveCwd,
              path: grepPath,
              grep: effectiveSingleGrep,
              context: request.context,
              signal,
              inCodemode,
              redactSecrets: request.redactSecrets,
            });
          } catch (error) {
            if (signal?.aborted && error instanceof Error && error.name === "AbortError") throw error;
            let msg = error instanceof Error ? error.message : String(error);
            const missingPath = splitPathSelector(grepPath).filePath;
            const isMissing = /file not found|ENOENT/i.test(msg);
            let recovered: Awaited<ReturnType<typeof renderReadGrep>> | undefined;
            if (isMissing) {
              const recovery = await recoverMissingReadPathWithRepoFuzzy(effectiveCwd, grepPath, signal);
              if (recovery.kind === "subproject") {
                grepPath = recovery.fullRequestPath;
                fuzzyPrefix = `[FUZZY-RESOLVED: ${recovery.relPath}]\n`;
                recovered = await renderReadGrep({
                  cwd: effectiveCwd,
                  path: grepPath,
                  grep: effectiveSingleGrep,
                  context: request.context,
                  signal,
                  inCodemode,
                  redactSecrets: request.redactSecrets,
                });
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
            if (!recovered) {
              const isRefusal = /Read refused:|Refused:|binary|exceeds|too large|directory|not a regular file/i.test(msg);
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
            grepResult = recovered;
          }
          const isRefused = grepResult.refused === true;
          const rawFinalText = `${fuzzyPrefix}${grepResult.text}`;
          const finalText = playbookRes.kind === "resolved" ? scrubPlaybookHostPath(rawFinalText, playbookRes) : rawFinalText;
          if (playbookRes.kind === "resolved") grepResult.displayPath = playbookRes.logicalPath;
          const projectRoot = detectProjectRoot(grepResult.canonicalPath ?? effectiveCwd).root;
          if (!isRefused && grepResult.canonicalPath && grepResult.digest && grepResult.tag && grepResult.intervals?.length) {
            seenLedger.record({
              canonicalPath: grepResult.canonicalPath,
              displayPath: grepResult.displayPath ?? grepResult.canonicalPath,
              digest: grepResult.digest,
              tag: grepResult.tag,
              intervals: grepResult.intervals,
              fullDelivered: false,
            });
          }
          if (!isRefused && grepResult.canonicalPath) {
            prewarmLspForFile(grepResult.canonicalPath, projectRoot, { hasSession: Boolean(ctx?.sessionManager), canMutate: sessionCanMutate(pi, ctx) });
          }
          if (isRefused) {
            const errReply = {
              isError: true,
              content: [{ type: "text" as const, text: finalText }],
              details: { exists: true, path: grepResult.displayPath, refused: true },
              structuredContent: structuredReadError(finalText, {
                exists: true,
                path: grepResult.displayPath,
                status: "refused",
              }),
            };
            recordLastStructuredResult("read", rawParams, errReply.structuredContent, request);
            return errReply;
          }
          const reply = {
            content: [{ type: "text" as const, text: finalText }],
            details: {
              tag: grepResult.tag,
              path: grepResult.displayPath,
              canonicalPath: grepResult.canonicalPath,
              intervals: grepResult.intervals,
              digest: grepResult.digest,
              blocks: grepResult.blocks,
              grep: effectiveSingleGrep,
              matchedWindows: grepResult.matchedWindows,
              totalWindows: grepResult.totalWindows,
              complete: grepResult.complete,
            },
            structuredContent: structuredReadSingle({
              ...grepResult,
              text: finalText,
            }),
          };
          const finalReply = attachGitHeadShiftNotice(reply, projectRoot, inCodemode ? Number.MAX_SAFE_INTEGER : READ_TEXT_TOKENS);
          recordLastStructuredResult("read", rawParams, finalReply.structuredContent, request);
          return finalReply;
        }

        const rawFullRequested = Boolean(
          rawParams && typeof rawParams === "object" && !Array.isArray(rawParams)
          && ((rawParams as any).full === true || String((rawParams as any).mode ?? "").trim().toLowerCase() === "full"),
        );
        const antiBlobRes = resolveAntiBlobRead(effectiveRequestPath, effectiveCwd, request.redactSecrets, rawFullRequested);
        if (antiBlobRes.kind === "error") {
          const errReply = {
            isError: true,
            content: [{ type: "text" as const, text: antiBlobRes.message }],
            details: { exists: antiBlobRes.exists, path: antiBlobRes.path, refused: true },
            structuredContent: structuredReadError(antiBlobRes.message, {
              exists: antiBlobRes.exists,
              path: antiBlobRes.path,
              status: "refused",
            }),
          };
          recordLastStructuredResult("read", rawParams, errReply.structuredContent, request);
          return errReply;
        }
        if (antiBlobRes.kind === "handled") {
          const reply = {
            content: [{ type: "text" as const, text: antiBlobRes.text }],
            details: antiBlobRes.details,
            structuredContent: structuredReadSingle({
              text: antiBlobRes.text,
              ...(antiBlobRes.tag ? { tag: antiBlobRes.tag } : {}),
              ...(antiBlobRes.digest ? { digest: antiBlobRes.digest } : {}),
              displayPath: antiBlobRes.displayPath,
              canonicalPath: antiBlobRes.canonicalPath,
              complete: true,
              summarized: antiBlobRes.summarized,
            }),
          };
          recordLastStructuredResult("read", rawParams, reply.structuredContent, request);
          return reply;
        }

        let effectivePath = effectiveRequestPath;
        let fuzzyPrefix = "";
        let result: Awaited<ReturnType<typeof renderRead>>;
        try {
          result = await renderRead({ cwd: effectiveCwd, path: effectivePath, signal, frontmatterExposureState, frontmatterMaxBytes: MARKDOWN_FRONTMATTER_BUDGET, inCodemode, redactSecrets: request.redactSecrets });
        } catch (error) {
          if (signal?.aborted && error instanceof Error && error.name === "AbortError") {
            throw error;
          }
          let msg = error instanceof Error ? error.message : String(error);
          const missingPath = playbookRes.kind === "resolved" ? playbookRes.logicalPath : splitPathSelector(request.path).filePath;
          const isMissing = /file not found|ENOENT/i.test(msg);
          let recoveredResult: Awaited<ReturnType<typeof renderRead>> | undefined;
          if (isMissing && playbookRes.kind !== "resolved") {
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
        if (playbookRes.kind === "resolved") {
          result.displayPath = playbookRes.logicalPath;
          result.text = scrubPlaybookHostPath(result.text, playbookRes);
        }
        // Surface explicit [CHANGED: #OLD → #NEW] notice when caller passed a stale #HASH on read
        const requestedHashMatch = /#([0-9A-Fa-f]{6,16})(?:$|:)/.exec(request.path);
        let staleHashNotice = "";
        if (
          requestedHashMatch?.[1]
          && result.tag
          && !isConditionalHash
          && requestedHashMatch[1].toUpperCase() !== result.tag.toUpperCase()
        ) {
          staleHashNotice = `[CHANGED: #${requestedHashMatch[1].toUpperCase()} → #${result.tag.toUpperCase()}]\n`;
        }
        // Recency-bounded repeat full-file dedupe (<=8 turns, same digest, bare or :full, fresh !== true)
        const isPlainFullRead = Boolean(
          !inCodemode
          && !isRefused
          && !result.raw
          && !result.image
          && !result.isDirectory
          && !isConditionalHash
          && (!parsedTarget.explicitSelector || parsedTarget.full === true || explicitFull === true)
          && !parsedTarget.selector
          && !parsedTarget.raw
          && !result.summarized
          && result.complete === true
          && result.canonicalPath
          && result.digest
          && result.tag
          && (result.lineCount ?? 0) >= 20,
        );
        if (isPlainFullRead && result.canonicalPath && result.digest && result.tag) {
          const recentDup = seenLedger.checkRecentFullRead({
            canonicalPath: result.canonicalPath,
            digest: result.digest,
            fresh: request.fresh,
            dedupe: request.dedupe,
            maxTurnsAgo: 8,
            currentTurn: activeTurn,
            branchEntries,
          });
          if (recentDup.elide) {
            const disp = result.displayPath ?? result.canonicalPath;
            const totalLines = result.lineCount ?? recentDup.lineCount ?? 0;
            let outlineLines: string[] = [];
            try {
              const rawSource = result.rawText ?? readFileSync(result.canonicalPath, "utf8");
              const linesArr = rawSource.split(/\r?\n/);
              const structural = await resolveStructuralBlocks({
                path: result.canonicalPath,
                text: rawSource,
                timeoutMs: 400,
                signal,
              }).catch(() => undefined);
              const infos = extractBlockSymbolInfo(structural?.blocks ?? [], linesArr);
              outlineLines = infos.slice(0, 20).map(i => `  ${i.qualifiedName}  :${i.block.start}..${i.block.end}`);
              const seenLineNums = Array.from({ length: linesArr.length }, (_, idx) => idx + 1);
              snapshots.record(result.canonicalPath, rawSource, seenLineNums, structural?.blocks);
            } catch {}
            const dedupeBody = [
              `${staleHashNotice}[${disp}#${result.tag} — unchanged in active context since Turn ${recentDup.sinceTurn} (${totalLines}L)]`,
              ...(outlineLines.length > 0 ? ["Symbols:", ...outlineLines] : []),
              "(pass :start..end or fresh:true for raw lines)",
            ].join("\n");
            const structured = structuredReadSingle({ ...result, text: dedupeBody, summarized: true });
            const dupReply = {
              content: [{ type: "text" as const, text: dedupeBody }],
              details: {
                path: disp,
                hash: result.tag,
                complete: true,
                dedupedSinceTurn: recentDup.sinceTurn,
              },
              structuredContent: structured,
            };
            recordLastStructuredResult("read", rawParams, structured, request);
            return dupReply;
          }
        }
        // Recency-bounded repeat structural-outline dedupe for >400L files (<=8 turns, same digest, bare read)
        const isBareOutlineRead = Boolean(
          !inCodemode
          && !isRefused
          && !result.raw
          && !result.image
          && !result.isDirectory
          && !isConditionalHash
          && !parsedTarget.explicitSelector
          && !parsedTarget.selector
          && !parsedTarget.raw
          && !explicitFull
          && !rawFullRequested
          && result.summarized === true
          && result.canonicalPath
          && result.digest
          && result.tag,
        );
        if (isBareOutlineRead && result.canonicalPath && result.digest && result.tag) {
          const recentOutline = seenLedger.checkRecentOutlineRead({
            canonicalPath: result.canonicalPath,
            digest: result.digest,
            fresh: request.fresh,
            dedupe: request.dedupe,
            maxTurnsAgo: 8,
            currentTurn: activeTurn,
            branchEntries,
          });
          if (recentOutline.elide) {
            const disp = result.displayPath ?? result.canonicalPath;
            const totalLines = result.lineCount ?? recentOutline.lineCount ?? 0;
            const lineLabel = totalLines > 0 ? `${totalLines.toLocaleString("en-US")}L ` : "";
            const dedupeBody = [
              `${staleHashNotice}[${disp}#${result.tag} — ${lineLabel}structural outline already in active context; pass :start..end, ::symbol, ?/pattern/, or fresh:true]`,
              `(unchanged since Turn ${recentOutline.sinceTurn}; SnapshotStore #${result.tag} refreshed)`,
            ].join("\n");
            const structured = structuredReadSingle({ ...result, text: dedupeBody, summarized: true });
            const dupReply = {
              content: [{ type: "text" as const, text: dedupeBody }],
              details: {
                path: disp,
                hash: result.tag,
                complete: false,
                summarized: true,
                dedupedSinceTurn: recentOutline.sinceTurn,
              },
              structuredContent: structured,
            };
            recordLastStructuredResult("read", rawParams, structured, request);
            return dupReply;
          }
        }
        let text = `${fuzzyPrefix}${staleHashNotice}${result.text}`;
        // Opus M2: Auto-unwrap pure JS/TS/MJS/DTS re-export stubs (especially in `node_modules/` or barrel `index.*`)
        if (
          playbookRes.kind !== "resolved"
          && !isRefused
          && !result.raw
          && !result.image
          && !result.isDirectory
          && !isConditionalHash
          && !parsedTarget.explicitSelector
          && !parsedTarget.selector
          && result.canonicalPath
        ) {
          try {
            const unwrapped = autoUnwrapPureReexportStub({
              canonicalPath: result.canonicalPath,
              rawText: result.rawText,
              cwd: effectiveCwd,
              maxInlinedLines: 200,
              redactSecrets: request.redactSecrets,
            });
            if (unwrapped) {
              const candidate = `${text}\n\n${unwrapped}`;
              if (referenceTokenCount(candidate) <= tokenCeiling) {
                text = candidate;
              }
            }
          } catch {}
        }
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
          && playbookRes.kind !== "resolved"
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
          && playbookRes.kind !== "resolved"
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
            // If symbol selector was fuzzy-recovered (e.g. typo `applyPach` -> `applyPatch`),
            // pass the corrected symbol name into `[Connected]` caller lookup!
            const fuzzyArrowMatch = /\[FUZZY-RESOLVED:[^\]]*→\s*([A-Za-z_$][A-Za-z0-9_$.]*)/.exec(result.text);
            const withinMatch = /^Within:\s+(?:function|method|class|interface|type|enum|struct|trait|member)\s+([A-Za-z_$][A-Za-z0-9_$.]*)/m.exec(result.text);
            const resolvedConnectedSymbol = fuzzyArrowMatch?.[1] ?? withinMatch?.[1] ?? symbolHint!;
            const connectedFooter = await buildCompactSymbolConnectedFooter({
              cwd: effectiveCwd,
              canonicalPath: result.canonicalPath,
              projectRoot,
              symbolHint: resolvedConnectedSymbol,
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
        if (
          isAmbientEdgesEnabled()
          && playbookRes.kind !== "resolved"
          && !symbolHint
          && Boolean(parsedTarget.selector)
          && !explicitFull
          && !result.summarized
          && !result.full
          && !isRefused
          && !result.raw
          && !result.image
          && !result.isDirectory
          && !isConditionalHash
          && result.canonicalPath
          && Array.isArray(result.intervals)
          && result.intervals.length > 0
        ) {
          try {
            const monolithFooter = await buildMonolithOutOfRangeCalleesFooter({
              canonicalPath: result.canonicalPath,
              intervals: result.intervals,
              timeoutMs: 250,
              signal,
            });
            if (monolithFooter) {
              const candidate = `${text}\n${monolithFooter}`;
              if (referenceTokenCount(candidate) <= tokenCeiling) {
                text = candidate;
              }
            }
          } catch {}
        }
        if (
          playbookRes.kind !== "resolved"
          && !inCodemode
          && !isRefused
          && !result.raw
          && !result.image
          && !result.isDirectory
          && !isConditionalHash
          && result.canonicalPath
        ) {
          try {
            const primed = await primeSubfolderConventions({
              sessionId: seenSessionId,
              cwd: effectiveCwd,
              targetPath: result.canonicalPath,
              projectRoot,
              signal,
            });
            if (primed) {
              const candidate = `${text}\n\n${primed.text}`;
              if (referenceTokenCount(candidate) <= tokenCeiling) {
                text = candidate;
              }
            }
          } catch {
            // Best-effort subfolder convention auto-prime never blocks or fails read.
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
        const outlineDelivered = Boolean(
          !skipSeenFull
          && result.summarized === true
          && !parsedTarget.explicitSelector
          && !parsedTarget.selector
          && !explicitFull
          && !rawFullRequested,
        );
        if (!isRefused && !result.raw && result.canonicalPath && result.digest && result.tag && (result.intervals?.length || fullDelivered || outlineDelivered)) {
          seenLedger.record({
            canonicalPath: result.canonicalPath,
            displayPath: result.displayPath ?? result.canonicalPath,
            digest: result.digest,
            tag: result.tag,
            intervals: result.intervals ?? [],
            fullDelivered,
            outlineDelivered,
            lineCount: result.lineCount,
            turn: activeTurn,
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
      const playbookBatchMap = new Map<string, Extract<PlaybookUriResolution, { kind: "resolved" }>>();
      const normalizedBatchPaths = request.paths!.map(p => {
        const pb = resolveJeitoPlaybookUri(p);
        if (pb.kind === "resolved") {
          playbookBatchMap.set(pb.resolvedRequestPath, pb);
          return pb.resolvedRequestPath;
        }
        return p;
      });
      request.paths = normalizedBatchPaths;
      const isBatchFrameUri = (rawEntry: string): boolean => {
        if (!looksLikeFrameUri(rawEntry)) return false;
        if (/[\\/]|\.\./.test(rawEntry)) return true;
        return !existsSync(resolve(effectiveCwd, rawEntry));
      };
      const isBatchScratchCell = (rawEntry: string): boolean => {
        const parsed = splitPathSelector(rawEntry);
        if (!SCRATCH_CELL_ID_RE.test(parsed.filePath)) return false;
        if (existsSync(resolve(effectiveCwd, parsed.filePath))) return false;
        const scratchBridge = (globalThis as Record<symbol, any>)[SCRATCH_CELL_BRIDGE_KEY];
        return Boolean(scratchBridge && typeof scratchBridge.readCell === "function");
      };
      const resolveScratchCellBatchItem = (idx: number, rawEntry: string) => {
        const parsedCellTarget = splitPathSelector(rawEntry);
        const scratchBridge = (globalThis as Record<symbol, any>)[SCRATCH_CELL_BRIDGE_KEY];
        const cellRes = scratchBridge?.readCell?.(parsedCellTarget.filePath, ctx);
        if (!cellRes || !cellRes.ok) {
          const errMsg = cellRes?.error ?? `Scratch cell not found: ${parsedCellTarget.filePath}`;
          return {
            ok: false as const,
            complete: false,
            text: `[${parsedCellTarget.filePath}]\n${errMsg}`,
            file: {
              requestIndexes: [idx],
              selectors: [rawEntry],
              retrySelector: rawEntry,
              status: "error" as const,
              mergedRequestCount: 1,
              path: parsedCellTarget.filePath,
              scratchCell: true,
              reason: errMsg,
              error: errMsg,
            },
          };
        }
        const normalizedCell = normalizeToLF(String(cellRes.code ?? ""));
        const cellLines = splitLogicalLines(normalizedCell).lines;
        let cellIntervals: Array<{ start: number; end: number }>;
        if (parsedCellTarget.selector) {
          try {
            cellIntervals = parseLineRanges(parsedCellTarget.selector, cellLines.length);
          } catch (selErr) {
            const errMsg = selErr instanceof Error ? selErr.message : String(selErr);
            return {
              ok: false as const,
              complete: false,
              text: `[${cellRes.id}]\n${errMsg}`,
              file: {
                requestIndexes: [idx],
                selectors: [rawEntry],
                retrySelector: rawEntry,
                status: "error" as const,
                mergedRequestCount: 1,
                path: cellRes.id,
                scratchCell: true,
                reason: errMsg,
                error: errMsg,
              },
            };
          }
        } else {
          cellIntervals = cellLines.length ? [{ start: 1, end: cellLines.length }] : [];
        }
        const rawSlice = cellIntervals.map(iv => cellLines.slice(iv.start - 1, iv.end).join("\n")).join("\n");
        const safeRawSlice = request.redactSecrets ? redactText(rawSlice) : rawSlice;
        if (parsedCellTarget.raw) {
          return {
            ok: true as const,
            complete: true,
            text: safeRawSlice,
            file: {
              requestIndexes: [idx],
              selectors: [rawEntry],
              retrySelector: rawEntry,
              status: "shown" as const,
              mergedRequestCount: 1,
              path: cellRes.id,
              tag: cellRes.hash,
              intervals: cellIntervals,
              scratchCell: true,
              raw: true as const,
              lineCount: cellLines.length,
              complete: true,
              text: safeRawSlice,
              rawText: safeRawSlice,
            },
          };
        }
        const isTail = Boolean(parsedCellTarget.selector && /^-\d+$/.test(parsedCellTarget.selector.trim()));
        const tailNote = isTail && cellIntervals.length === 1
          ? `lines ${cellIntervals[0]!.start}..${cellIntervals[0]!.end} of ${cellLines.length}\n`
          : "";
        const numberedBody = cellIntervals
          .map(iv => formatNumberedLines(cellLines.slice(iv.start - 1, iv.end), iv.start))
          .join("\n…\n");
        const fullText = `[${cellRes.id}#${cellRes.hash}]\n${tailNote}${numberedBody}`;
        const finalText = request.redactSecrets ? redactText(fullText) : fullText;
        return {
          ok: true as const,
          complete: true,
          text: finalText,
          file: {
            requestIndexes: [idx],
            selectors: [rawEntry],
            retrySelector: rawEntry,
            status: "shown" as const,
            mergedRequestCount: 1,
            path: cellRes.id,
            tag: cellRes.hash,
            intervals: cellIntervals,
            scratchCell: true,
            lineCount: cellLines.length,
            complete: true,
            text: finalText,
            rawText: safeRawSlice,
          },
        };
      };
      const resolveFrameBatchItem = (idx: number, rawEntry: string, grepPattern?: string) => {
        const frameRes = resolveFrameRead({
          rawPath: rawEntry,
          cwd: effectiveCwd,
          sessionId: seenSessionId,
          grep: grepPattern,
          context: request.context,
        });
        if (!frameRes || frameRes.kind === "not_found" || frameRes.kind === "error") {
          const msg = frameRes?.text ?? `Frame not found: ${rawEntry}`;
          return {
            ok: false as const,
            complete: false,
            text: msg,
            file: {
              requestIndexes: [idx],
              selectors: [rawEntry],
              retrySelector: rawEntry,
              status: (frameRes?.refused ? "refused" : "error") as "error",
              mergedRequestCount: 1,
              path: frameRes?.displayPath ?? rawEntry,
              frame: true,
              readOnly: true,
              reason: msg,
              error: msg,
            },
          };
        }
        const finalText = request.redactSecrets ? redactText(frameRes.text) : frameRes.text;
        return {
          ok: true as const,
          complete: frameRes.complete ?? true,
          text: finalText,
          file: {
            requestIndexes: [idx],
            selectors: [rawEntry],
            retrySelector: rawEntry,
            status: "shown_no_authority" as const,
            mergedRequestCount: 1,
            path: frameRes.displayPath,
            frame: true,
            readOnly: true,
            lineCount: frameRes.lineCount,
            complete: frameRes.complete ?? true,
            summarized: frameRes.summarized ?? false,
            text: finalText,
            rawText: frameRes.rawText,
          },
        };
      };
      const hasBatchGrep = request.grep !== undefined || request.paths!.some(p => parseInlineReadGrepShorthand(p).grep !== undefined);
      if (hasBatchGrep) {
        const batchFiles: any[] = [];
        const batchTexts: string[] = [];
        let shownCount = 0;
        let errorCount = 0;
        let allComplete = true;
        for (let idx = 0; idx < request.paths!.length; idx++) {
          const rawEntry = request.paths![idx]!;
          if (isBatchFrameUri(rawEntry)) {
            const item = resolveFrameBatchItem(idx, rawEntry, request.grep);
            if (item.ok) {
              shownCount++;
              if (item.complete === false) allComplete = false;
            } else {
              errorCount++;
              allComplete = false;
            }
            batchTexts.push(item.text);
            batchFiles.push(item.file);
            continue;
          }
          if (isBatchScratchCell(rawEntry)) {
            const item = resolveScratchCellBatchItem(idx, rawEntry);
            if (item.ok) {
              shownCount++;
              if (item.complete === false) allComplete = false;
            } else {
              errorCount++;
              allComplete = false;
            }
            batchTexts.push(item.text);
            batchFiles.push(item.file);
            continue;
          }
          const inlineEntry = parseInlineReadGrepShorthand(rawEntry);
          const entryGrep = inlineEntry.grep ?? request.grep;
          if (!entryGrep) {
            try {
              const r = await renderRead({ cwd: effectiveCwd, path: rawEntry, signal, frontmatterExposureState, frontmatterMaxBytes: MARKDOWN_FRONTMATTER_BUDGET, inCodemode, redactSecrets: request.redactSecrets });
              shownCount++;
              batchTexts.push(r.text);
              batchFiles.push({
                requestIndexes: [idx],
                selectors: [rawEntry],
                retrySelector: rawEntry,
                status: r.tag ? "shown" : "shown_no_authority",
                mergedRequestCount: 1,
                canonicalPath: r.canonicalPath,
                path: r.displayPath,
                tag: r.tag,
                intervals: r.intervals,
                digest: r.digest,
                blocks: r.blocks,
                lineCount: r.lineCount,
                complete: r.complete,
                text: r.text,
                rawText: r.rawText,
              });
            } catch (error) {
              errorCount++;
              allComplete = false;
              const msg = error instanceof Error ? error.message : String(error);
              batchTexts.push(`[${rawEntry}]\n${msg}`);
              batchFiles.push({ requestIndexes: [idx], selectors: [rawEntry], retrySelector: rawEntry, status: "error", mergedRequestCount: 1, path: rawEntry, reason: msg });
            }
            continue;
          }
          try {
            const r = await renderReadGrep({
              cwd: effectiveCwd,
              path: inlineEntry.path,
              grep: entryGrep,
              context: request.context,
              signal,
              inCodemode,
              redactSecrets: request.redactSecrets,
            });
            if (r.refused) {
              errorCount++;
              allComplete = false;
              batchTexts.push(r.text);
              batchFiles.push({ requestIndexes: [idx], selectors: [rawEntry], retrySelector: rawEntry, status: "error", mergedRequestCount: 1, path: r.displayPath ?? inlineEntry.path, reason: r.error ?? r.text });
            } else {
              shownCount++;
              if (r.complete === false) allComplete = false;
              batchTexts.push(r.text);
              batchFiles.push({
                requestIndexes: [idx],
                selectors: [rawEntry],
                retrySelector: rawEntry,
                status: r.tag && r.intervals?.length ? "shown" : "shown_no_authority",
                mergedRequestCount: 1,
                canonicalPath: r.canonicalPath,
                path: r.displayPath,
                tag: r.tag,
                intervals: r.intervals,
                digest: r.digest,
                blocks: r.blocks,
                lineCount: r.lineCount,
                complete: r.complete,
                text: r.text,
                rawText: r.rawText,
              });
              if (r.canonicalPath && r.digest && r.tag && r.intervals?.length) {
                seenLedger.record({
                  canonicalPath: r.canonicalPath,
                  displayPath: r.displayPath ?? r.canonicalPath,
                  digest: r.digest,
                  tag: r.tag,
                  intervals: r.intervals,
                  fullDelivered: false,
                });
              }
              if (r.canonicalPath) {
                prewarmLspForFile(r.canonicalPath, detectProjectRoot(r.canonicalPath).root, { hasSession: Boolean(ctx?.sessionManager), canMutate: sessionCanMutate(pi, ctx) });
              }
            }
          } catch (error) {
            errorCount++;
            allComplete = false;
            const msg = error instanceof Error ? error.message : String(error);
            batchTexts.push(`[${inlineEntry.path}]\n${msg}`);
            batchFiles.push({ requestIndexes: [idx], selectors: [rawEntry], retrySelector: rawEntry, status: "error", mergedRequestCount: 1, path: inlineEntry.path, reason: msg });
          }
        }
        const batchRes = {
          text: batchTexts.join("\n\n"),
          files: batchFiles,
          counts: { requested: request.paths!.length, groups: batchFiles.length, shown: shownCount, errors: errorCount, omitted: 0 },
          complete: allComplete && errorCount === 0,
        };
        const reply = {
          content: [{ type: "text" as const, text: batchRes.text }],
          details: { files: batchRes.files, counts: batchRes.counts, complete: batchRes.complete, ...(request.grep ? { grep: request.grep } : {}) },
          structuredContent: structuredReadBatch(batchRes),
        };
        const finalReply = attachGitHeadShiftNotice(reply, detectProjectRoot(effectiveCwd).root, inCodemode ? Number.MAX_SAFE_INTEGER : READ_TEXT_TOKENS);
        recordLastStructuredResult("read", rawParams, finalReply.structuredContent, request);
        return finalReply;
      }

      const virtualEntries: Array<{ idx: number; rawEntry: string; kind: "frame" | "scratch" }> = [];
      const diskEntries: Array<{ idx: number; rawEntry: string }> = [];
      for (let idx = 0; idx < request.paths!.length; idx++) {
        const rawEntry = request.paths![idx]!;
        if (isBatchFrameUri(rawEntry)) virtualEntries.push({ idx, rawEntry, kind: "frame" });
        else if (isBatchScratchCell(rawEntry)) virtualEntries.push({ idx, rawEntry, kind: "scratch" });
        else diskEntries.push({ idx, rawEntry });
      }

      const resolvedDiskPaths = await Promise.all(
        diskEntries.map(async ({ idx, rawEntry }) => {
          const parsed = splitPathSelector(rawEntry);
          const filePart = parsed.filePath;
          if (!filePart || isAbsolute(filePart) || filePart.startsWith("~")) return { idx, input: rawEntry };
          const abs = resolve(effectiveCwd, filePart);
          if (existsSync(abs)) return { idx, input: rawEntry };
          const rec = await recoverMissingReadPathWithRepoFuzzy(effectiveCwd, rawEntry, signal);
          if (rec.kind === "subproject") return { idx, input: rec.fullRequestPath, fuzzyResolved: rec.relPath };
          if (rec.kind === "suggested") return { idx, input: rawEntry, suggested: rec.candidates };
          if (rec.kind === "ambiguous_subproject") return { idx, input: rawEntry, suggested: rec.candidates };
          return { idx, input: rawEntry };
        }),
      );
      const diskResult = resolvedDiskPaths.length > 0
        ? await (async () => {
            if (inCodemode || request.fresh === true || request.dedupe === "none") {
              return renderReadBatch({ cwd: effectiveCwd, paths: resolvedDiskPaths.map(r => r.input), signal, frontmatterExposureState, frontmatterMaxBytes: MARKDOWN_FRONTMATTER_BUDGET, inCodemode, redactSecrets: request.redactSecrets });
            }
            const elidedByDiskIdx = new Map<number, any>();
            const freshTargets: Array<{ diskIdx: number; input: string }> = [];
            for (let di = 0; di < resolvedDiskPaths.length; di++) {
              const item = resolvedDiskPaths[di]!;
              const parsedSel = splitPathSelector(item.input);
              if (!parsedSel.explicitSelector && !parsedSel.selector && !parsedSel.raw && parsedSel.filePath) {
                try {
                  const absCandidate = resolve(effectiveCwd, parsedSel.filePath);
                  if (existsSync(absCandidate)) {
                    const st = statSync(absCandidate);
                    if (st.isFile() && st.size > 0 && st.size <= 256_000) {
                      const canon = realpathSync(absCandidate);
                      const rawTxt = readFileSync(canon, "utf8");
                      const lineArr = rawTxt.split(/\r?\n/);
                      if (lineArr.length >= 20) {
                        const dig = computeDigest(rawTxt);
                        const dup = seenLedger.checkRecentFullRead({
                          canonicalPath: canon,
                          digest: dig,
                          fresh: request.fresh,
                          dedupe: request.dedupe,
                          maxTurnsAgo: 8,
                          currentTurn: activeTurn,
                          branchEntries,
                        });
                        if (dup.elide && dup.tag) {
                          const disp = dup.displayPath || parsedSel.filePath;
                          const seenNums = Array.from({ length: lineArr.length }, (_, k) => k + 1);
                          snapshots.record(canon, rawTxt, seenNums);
                          const dedupeText = `[${disp}#${dup.tag} — unchanged in active context since Turn ${dup.sinceTurn} (${lineArr.length}L)]\n(pass :start..end or fresh:true for raw lines)`;
                          elidedByDiskIdx.set(di, {
                            requestIndexes: [di],
                            selectors: [item.input],
                            retrySelector: item.input,
                            status: "shown" as const,
                            mergedRequestCount: 1,
                            canonicalPath: canon,
                            path: disp,
                            tag: dup.tag,
                            intervals: [{ start: 1, end: lineArr.length }],
                            digest: dig,
                            lineCount: lineArr.length,
                            complete: true,
                            summarized: true,
                            dedupedSinceTurn: dup.sinceTurn,
                            text: dedupeText,
                          });
                          continue;
                        }
                      }
                    }
                  }
                } catch {}
              }
              freshTargets.push({ diskIdx: di, input: item.input });
            }
            if (elidedByDiskIdx.size === 0) {
              return renderReadBatch({ cwd: effectiveCwd, paths: resolvedDiskPaths.map(r => r.input), signal, frontmatterExposureState, frontmatterMaxBytes: MARKDOWN_FRONTMATTER_BUDGET, inCodemode, redactSecrets: request.redactSecrets });
            }
            const renderedFresh = freshTargets.length > 0
              ? await renderReadBatch({ cwd: effectiveCwd, paths: freshTargets.map(t => t.input), signal, frontmatterExposureState, frontmatterMaxBytes: MARKDOWN_FRONTMATTER_BUDGET, inCodemode, redactSecrets: request.redactSecrets })
              : { text: "", files: [] as any[], counts: { requested: 0, groups: 0, shown: 0, errors: 0, omitted: 0 }, complete: true };
            const remappedFreshFiles = renderedFresh.files.map((f: any) => ({
              ...f,
              requestIndexes: Array.isArray(f.requestIndexes)
                ? f.requestIndexes.map((fi: number) => freshTargets[fi]?.diskIdx ?? fi)
                : f.requestIndexes,
            }));
            const allFiles = [...elidedByDiskIdx.values(), ...remappedFreshFiles].sort(
              (a, b) => (a.requestIndexes?.[0] ?? 0) - (b.requestIndexes?.[0] ?? 0),
            );
            return {
              text: allFiles.map((f: any) => f.text).filter(Boolean).join("\n\n"),
              files: allFiles,
              counts: {
                requested: resolvedDiskPaths.length,
                groups: allFiles.length,
                shown: renderedFresh.counts.shown + elidedByDiskIdx.size,
                errors: renderedFresh.counts.errors,
                omitted: renderedFresh.counts.omitted,
              },
              complete: renderedFresh.complete,
            };
          })()
        : { text: "", files: [] as Awaited<ReturnType<typeof renderReadBatch>>["files"], counts: { requested: 0, groups: 0, shown: 0, errors: 0, omitted: 0 }, complete: true };
      const batchHints: string[] = [];
      for (let i = 0; i < resolvedDiskPaths.length; i++) {
        const info = resolvedDiskPaths[i]!;
        if (info.fuzzyResolved) {
          batchHints.push(`[FUZZY-RESOLVED: ${info.fuzzyResolved}]`);
        } else if (info.suggested?.length) {
          const missing = splitPathSelector(info.input).filePath;
          batchHints.push(`Closest repo match(es) for ${missing}: ${info.suggested.join(", ")}`);
          for (const f of diskResult.files) {
            if (f.status === "error" && (f.path === missing || f.selectors.some(s => s.startsWith(missing)))) {
              f.error = `${f.error ?? "File not found"} Closest repo match(es): ${info.suggested.join(", ")}.`;
            }
          }
        }
      }

      let result = diskResult;
      if (virtualEntries.length > 0) {
        const remappedDiskFiles = diskResult.files.map((f: any) => ({
          ...f,
          requestIndexes: Array.isArray(f.requestIndexes)
            ? f.requestIndexes.map((di: number) => resolvedDiskPaths[di]?.idx ?? di)
            : f.requestIndexes,
        }));
        let virtualShown = 0;
        let virtualErrors = 0;
        let virtualComplete = true;
        const virtualFiles: any[] = [];
        for (const ve of virtualEntries) {
          const resolved = ve.kind === "scratch"
            ? resolveScratchCellBatchItem(ve.idx, ve.rawEntry)
            : resolveFrameBatchItem(ve.idx, ve.rawEntry);
          if (resolved.ok) {
            virtualShown++;
            if (resolved.complete === false) virtualComplete = false;
          } else {
            virtualErrors++;
            virtualComplete = false;
          }
          virtualFiles.push(resolved.file);
        }
        const mergedFiles = [...remappedDiskFiles, ...virtualFiles].sort((a, b) => {
          const ai = Array.isArray(a.requestIndexes) && a.requestIndexes.length > 0 ? Math.min(...a.requestIndexes) : 0;
          const bi = Array.isArray(b.requestIndexes) && b.requestIndexes.length > 0 ? Math.min(...b.requestIndexes) : 0;
          return ai - bi;
        });
        const mergedTexts = mergedFiles
          .map((f: any) => (typeof f.text === "string" && f.text ? f.text : (f.reason ? `[${f.path ?? f.retrySelector}]\n${f.reason}` : "")))
          .filter(Boolean);
        result = {
          text: mergedTexts.join("\n\n"),
          files: mergedFiles,
          counts: {
            requested: request.paths!.length,
            groups: mergedFiles.length,
            shown: diskResult.counts.shown + virtualShown,
            errors: diskResult.counts.errors + virtualErrors,
            omitted: diskResult.counts.omitted,
          },
          complete: diskResult.complete && virtualComplete && virtualErrors === 0,
        };
      }
      let batchText = batchHints.length > 0 ? `${batchHints.join("\n")}\n${result.text}` : result.text;
      // Opus M1: Cross-file shared-state header on batch `read({ paths })` with >=3 workspace code files
      try {
        const sharedHeader = buildBatchSharedStateHeader(result.files);
        if (sharedHeader) {
          batchText = `${sharedHeader}\n\n${batchText}`;
        }
      } catch {}
      if (!inCodemode) {
        try {
          const batchRoot = detectProjectRoot(effectiveCwd).root;
          // First-entry local AGENTS.md conventions on batch `read({ paths })` (local hub warnings suppressed on read-only)
          const primedBlocks: string[] = [];
          for (const f of result.files) {
            if (f.status !== "shown" || !f.canonicalPath) continue;
            const primed = await primeSubfolderConventions({
              sessionId: seenSessionId,
              cwd: effectiveCwd,
              targetPath: f.canonicalPath,
              projectRoot: batchRoot,
              signal,
            });
            if (primed) {
              primedBlocks.push(primed.text);
              if (primedBlocks.length >= 2) break;
            }
          }
          if (primedBlocks.length > 0) {
            batchText = `${batchText}\n\n${primedBlocks.join("\n\n")}`;
          }
        } catch {}
      }
      if (playbookBatchMap.size > 0) {
        for (const pb of playbookBatchMap.values()) {
          batchText = scrubPlaybookHostPath(batchText, pb);
        }
        for (const file of result.files) {
          for (const pb of playbookBatchMap.values()) {
            if (file.canonicalPath === pb.realTarget || file.path === pb.realTarget) {
              file.path = pb.logicalPath;
            }
          }
        }
      }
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
        content: [{ type: "text" as const, text: batchText }],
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
  } as any);
}
const ALLOWED_READ_KEYS = new Set(["path", "paths", "symbols", "grep", "context", "tail", "connect", "fresh", "dedupe", "lines", "symbol", "section", "mode", "full", "cwd", "redactSecrets", "expect"]);

function validateReadRequest(params: unknown): { path?: string; paths?: string[]; grep?: string; context?: number; connect?: boolean; fresh?: boolean; dedupe?: "session" | "none"; cwd?: string; redactSecrets?: boolean; expect?: string } {
  if (!params || typeof params !== "object" || Array.isArray(params)) throw new Error("Read refused: parameters must be an object with path and/or paths.");
  const value = params as Record<string, unknown>;
  const unknown = Object.keys(value).filter(key => !ALLOWED_READ_KEYS.has(key));
  if (unknown.length) {
    for (const key of unknown) delete value[key];
    const warnSym = Symbol.for("jeito.normalizerWarnings.v1");
    const existing = Array.isArray((value as Record<symbol, unknown>)[warnSym])
      ? ([...(value as Record<symbol, string[]>)[warnSym]!] as string[])
      : [];
    existing.push(`read: ignored unrecognized parameter(s): ${unknown.join(", ")}.`);
    Object.defineProperty(value, warnSym, { value: existing, enumerable: false, configurable: true });
  }
  if (value.grep !== undefined && (typeof value.grep !== "string" || !value.grep.trim())) throw new Error("Read refused: grep must be a non-empty string.");
  if (value.context !== undefined && (typeof value.context !== "number" || !Number.isFinite(value.context) || value.context < 0)) throw new Error("Read refused: context must be a non-negative integer (0..20).");
  if (value.connect !== undefined && typeof value.connect !== "boolean") throw new Error("Read refused: connect must be a boolean.");
  if (value.fresh !== undefined && typeof value.fresh !== "boolean") throw new Error("Read refused: fresh must be a boolean.");
  if (value.full !== undefined && typeof value.full !== "boolean") throw new Error("Read refused: full must be a boolean.");
  if (value.cwd !== undefined && typeof value.cwd !== "string") throw new Error("Read refused: cwd must be a string.");
  if (value.redactSecrets !== undefined && typeof value.redactSecrets !== "boolean") throw new Error("Read refused: redactSecrets must be a boolean.");
  if (value.expect !== undefined && typeof value.expect !== "string") throw new Error("Read refused: expect must be a string.");
  if (value.dedupe !== undefined && value.dedupe !== "session" && value.dedupe !== "none") throw new Error("Read refused: dedupe must be 'session' or 'none'.");
  let explicitSymbols: string[] | undefined;
  if (value.symbols !== undefined) {
    if (!Array.isArray(value.symbols) || value.symbols.length === 0) {
      throw new Error("Read refused: symbols must be a non-empty array of symbol name strings.");
    }
    explicitSymbols = [];
    for (let i = 0; i < value.symbols.length; i++) {
      if (typeof value.symbols[i] !== "string" || !(value.symbols[i] as string).trim()) {
        throw new Error(`Read refused: symbols[${i}] must be a non-empty string.`);
      }
      explicitSymbols.push((value.symbols[i] as string).trim().replace(/^:+/, ""));
    }
  }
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
    if (looksLikeFrameUri(item)) {
      expanded.push(item);
      continue;
    }
    const split = splitMultiFilePaths(item);
    if (split) expanded.push(...split.map(entry => expandTilde(entry)));
    else expanded.push(expandTilde(item));
  }
  if (explicitSymbols && explicitSymbols.length > 0) {
    if (expanded.length !== 1) {
      throw new Error("Read refused: symbols[] requires a single file path.");
    }
    const base = expanded[0]!;
    const parsedBase = splitPathSelector(base);
    if (parsedBase.explicitSelector) {
      throw new Error("Read refused: path already carries a selector; do not pass both an inline selector and symbols[].");
    }
    expanded[0] = `${base}::${explicitSymbols.join(",")}`;
  }
  if (expanded.length > 24) throw new Error(`Read refused: ${expanded.length} paths exceed the 24-item batch limit. Split into multiple calls.`);
  const trimmedCwd = typeof value.cwd === "string" ? value.cwd.trim() : "";
  const trimmedExpect = typeof value.expect === "string" ? value.expect.trim() : "";
  const trimmedGrep = typeof value.grep === "string" ? value.grep.trim() : "";
  const parsedContext = typeof value.context === "number" && Number.isFinite(value.context)
    ? Math.max(0, Math.min(20, Math.trunc(value.context)))
    : undefined;
  const extras = {
    ...(trimmedGrep ? { grep: trimmedGrep } : {}),
    ...(parsedContext !== undefined ? { context: parsedContext } : {}),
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

const MAX_READ_GLOB_FILES = 24;

async function expandReadGlobEntries(
  cwd: string,
  entries: readonly string[],
  signal?: AbortSignal,
): Promise<{ expanded: boolean; entries: string[]; error?: string; failedPattern?: string }> {
  let anyExpanded = false;
  const out: string[] = [];
  for (const rawEntry of entries) {
    if (looksLikeFrameUri(rawEntry) || /^jeito:/i.test(rawEntry)) {
      out.push(rawEntry);
      continue;
    }
    const inlineGrepMatch = /^(.+?)\?\/(.+)\/([ims]*)$/.exec(rawEntry);
    const coreEntry = inlineGrepMatch?.[1] ? inlineGrepMatch[1] : rawEntry;
    const inlineGrepSuffix = inlineGrepMatch?.[1] ? rawEntry.slice(inlineGrepMatch[1].length) : "";
    const parsed = splitPathSelector(coreEntry);
    let filePart = parsed.filePath;
    const strayDoubleColon = filePart.indexOf("::");
    if (strayDoubleColon > 0) {
      const beforeDc = filePart.slice(0, strayDoubleColon);
      const beforeDcExpanded = expandTilde(beforeDc);
      const beforeDcCandidate = isAbsolute(beforeDcExpanded) ? beforeDcExpanded : resolve(cwd, beforeDcExpanded);
      if (/\.(?:jsonl?|ndjson|csv|tsv)$/i.test(beforeDc) || existsSync(beforeDcCandidate)) {
        filePart = beforeDc;
      }
    }
    const selectorSuffix = coreEntry.slice(filePart.length) + inlineGrepSuffix;
    const expandedPath = expandTilde(filePart);
    const literalCandidate = isAbsolute(expandedPath) ? expandedPath : resolve(cwd, expandedPath);
    if (!hasGlobPattern(expandedPath) || existsSync(literalCandidate)) {
      out.push(rawEntry);
      continue;
    }
    anyExpanded = true;
    const remaining = Math.max(1, MAX_READ_GLOB_FILES - out.length);
    const matched = await expandGlobFiles(cwd, expandedPath, { limit: remaining, signal });
    if (matched.files.length === 0) {
      return {
        expanded: true,
        entries: [],
        error: `Read error: no files matched glob pattern ${JSON.stringify(filePart)} in ${cwd}.`,
        failedPattern: filePart,
      };
    }
    for (const absFile of matched.files) {
      const rel = relative(cwd, absFile).replace(/\\/g, "/");
      const disp = rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : absFile;
      out.push(`${disp}${selectorSuffix}`);
      if (out.length >= MAX_READ_GLOB_FILES) break;
    }
    if (out.length >= MAX_READ_GLOB_FILES) break;
  }
  return { expanded: anyExpanded, entries: out };
}


// ponytail: agents pack multiple file:selector entries into one string, or into both path and
// paths at once. A comma-separated segment whose file-part (before the first colon) ends with a
// dot-extension is a distinct file — bare range/section chunks (220-260, section/x#2) never match.
// Applied to every collected item so merged path+paths inputs also expand correctly.
const NUMERIC_RANGE_CHUNK = /^(?:-\d+|\d+(?:\.\.\d+|-\d*|\+\d+)?)$/;

function splitCommasOutsideDelimiters(raw: string): string[] {
  const out: string[] = [];
  let braceDepth = 0;
  let bracketDepth = 0;
  let quote: '"' | "'" | null = null;
  let start = 0;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!;
    if (quote) {
      if (c === "\\") { i++; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === "{") braceDepth++;
    else if (c === "}" && braceDepth > 0) braceDepth--;
    else if (c === "[") bracketDepth++;
    else if (c === "]" && bracketDepth > 0) bracketDepth--;
    else if (c === "," && braceDepth === 0 && bracketDepth === 0) {
      const seg = raw.slice(start, i).trim();
      if (seg) out.push(seg);
      start = i + 1;
    }
  }
  const tail = raw.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

function splitMultiFilePaths(raw: string): string[] | undefined {
  const segments = splitCommasOutsideDelimiters(raw);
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
  return grouped.length >= 2 && grouped.length <= 24 ? grouped : undefined;
}

// ============================================================================
// Opus M2: Auto-Unwrap Pure JS/TS/MJS/DTS Re-Export Stubs (`<=30` non-empty lines)
// ============================================================================

const REEXPORT_STUB_EXT_RE = /\.(?:[cm]?[jt]sx?|d\.[cm]?ts)$/i;

function stripCommentsAndDirectivesForStub(source: string): string {
  let s = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "");
  // Remove pure directives & CJS __esModule boilerplate
  s = s.replace(/^\s*['"]use (?:client|strict|server)['"]\s*;?\s*$/gm, "");
  s = s.replace(/^\s*Object\.defineProperty\s*\(\s*exports\s*,\s*['"]__esModule['"][^)]*\)\s*;?\s*$/gm, "");
  return s;
}

function extractPureReexportTargets(source: string): string[] | undefined {
  const cleaned = stripCommentsAndDirectivesForStub(source);
  const nonEmptyLines = cleaned.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (nonEmptyLines.length === 0 || nonEmptyLines.length > 30) return undefined;

  const collapsed = nonEmptyLines.join("\n");
  let rem = collapsed;
  const targets: string[] = [];
  const addTarget = (spec: string) => {
    if ((spec.startsWith("./") || spec.startsWith("../")) && !targets.includes(spec)) {
      targets.push(spec);
    }
  };

  const stmtPatterns: Array<{ re: RegExp; captureGroup?: number }> = [
    { re: /^\s*export\s+(?:type\s+)?\*\s*(?:as\s+[A-Za-z_$][A-Za-z0-9_$]*\s+)?from\s+['"]([^'"]+)['"]\s*;?\s*/, captureGroup: 1 },
    { re: /^\s*export\s+(?:type\s+)?\{[^}]*\}\s*from\s+['"]([^'"]+)['"]\s*;?\s*/, captureGroup: 1 },
    { re: /^\s*import\s+(?:type\s+)?(?:\*\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*|\{[^}]*\}|[A-Za-z_$][A-Za-z0-9_$]*(?:\s*,\s*\{[^}]*\})?)\s+from\s+['"]([^'"]+)['"]\s*;?\s*/, captureGroup: 1 },
    { re: /^\s*export\s+(?:type\s+)?\{[^}]*\}\s*;?\s*/ },
    { re: /^\s*export\s+default\s+[A-Za-z_$][A-Za-z0-9_$]*\s*;?\s*/ },
    { re: /^\s*(?:module\.exports|exports(?:\.[A-Za-z_$][A-Za-z0-9_$]*)?)\s*=\s*require\s*\(\s*['"]([^'"]+)['"]\s*\)\s*;?\s*/, captureGroup: 1 },
    { re: /^\s*(?:tslib_1\.)?__exportStar\s*\(\s*require\s*\(\s*['"]([^'"]+)['"]\s*\)\s*,\s*exports\s*\)\s*;?\s*/, captureGroup: 1 },
    { re: /^\s*(?:const|let|var)\s+[A-Za-z_$][A-Za-z0-9_$]*\s*=\s*require\s*\(\s*['"]([^'"]+)['"]\s*\)\s*;?\s*/, captureGroup: 1 },
    { re: /^\s*module\.exports\s*=\s*(?:[A-Za-z_$][A-Za-z0-9_$]*|\{[^}]*\})\s*;?\s*/ },
  ];

  let guard = 0;
  while (rem.trim().length > 0 && guard < 40) {
    guard++;
    let matched = false;
    for (const pat of stmtPatterns) {
      const m = pat.re.exec(rem);
      if (m && m[0].length > 0) {
        if (pat.captureGroup && m[pat.captureGroup]) addTarget(m[pat.captureGroup]!);
        rem = rem.slice(m[0].length);
        matched = true;
        break;
      }
    }
    if (!matched) return undefined;
  }

  if (rem.trim().length > 0) return undefined;
  if (targets.length === 0 || targets.length > 3) return undefined;
  return targets;
}

function isTrivialEmptyDts(absPath: string): boolean {
  try {
    const txt = stripCommentsAndDirectivesForStub(readFileSync(absPath, "utf8")).trim();
    return txt === "" || txt === "export {}" || txt === "export {};";
  } catch {
    return true;
  }
}

function resolveReexportTargetFile(
  fromCanonical: string,
  specifier: string,
  preferRuntimeJs = false,
): string | undefined {
  const baseDir = dirname(fromCanonical);
  const rawAbs = resolve(baseDir, specifier);
  const stripped = rawAbs.replace(/\.(?:[cm]?js|jsx|[cm]?ts|tsx|d\.[cm]?ts)$/i, "");
  const candidates: string[] = [];

  // 1. Prefer `../src/` source when inside a compiled `dist/` / `build/` / `lib/` directory
  const normFrom = fromCanonical.replace(/\\/g, "/");
  const distMatch = /^(.*)\/(?:dist|build|lib|esm|cjs)(\/.*)?$/.exec(normFrom);
  if (distMatch?.[1]) {
    const distSeg = normFrom.slice(distMatch[1].length + 1).split("/")[0]!;
    const relInsideDist = relative(resolve(distMatch[1], distSeg), stripped);
    if (relInsideDist && !relInsideDist.startsWith("..")) {
      for (const ext of [".ts", ".tsx", ".mts", "/index.ts", "/index.tsx"]) {
        candidates.push(resolve(distMatch[1], "src", `${relInsideDist}${ext}`));
      }
    }
  }

  // 2. When the user explicitly requested a runtime JS file (`.js`/`.mjs`/`.cjs`), prefer the
  // executable runtime sibling (`.js`/`.mjs`/`.cjs`) BEFORE `.d.ts` so runtime inspection
  // (e.g. `node_modules/nuqs/dist/adapters/react-router/v8.js -> v7.js`) reveals real code.
  if (preferRuntimeJs) {
    candidates.push(
      rawAbs,
      `${stripped}.js`,
      `${stripped}.mjs`,
      `${stripped}.cjs`,
      join(rawAbs, "index.js"),
      join(rawAbs, "index.mjs"),
      join(rawAbs, "index.cjs"),
    );
  } else {
    // Prefer non-empty `.d.ts` / `.d.mts` when target is compiled JS (for `.d.ts`/`.ts` callers)
    const isJsTarget = /\.(?:[cm]?js|jsx)$/i.test(rawAbs) || !extname(rawAbs);
    if (isJsTarget) {
      const dtsCandidates = [
        `${stripped}.d.ts`,
        `${stripped}.d.mts`,
        `${stripped}.d.cts`,
        join(rawAbs, "index.d.ts"),
        join(rawAbs, "index.d.mts"),
      ];
      for (const dts of dtsCandidates) {
        if (existsSync(dts)) {
          try {
            if (statSync(dts).isFile() && !isTrivialEmptyDts(dts)) {
              candidates.push(dts);
            }
          } catch {}
        }
      }
    }
  }

  // 3. Direct & standard TS/JS/DTS fallback extensions
  candidates.push(
    rawAbs,
    `${stripped}.ts`,
    `${stripped}.tsx`,
    `${stripped}.mts`,
    `${stripped}.js`,
    `${stripped}.mjs`,
    `${stripped}.cjs`,
    `${stripped}.d.ts`,
    `${stripped}.d.mts`,
    `${stripped}.d.cts`,
    join(rawAbs, "index.ts"),
    join(rawAbs, "index.tsx"),
    join(rawAbs, "index.js"),
    join(rawAbs, "index.mjs"),
    join(rawAbs, "index.cjs"),
    join(rawAbs, "index.d.ts"),
    join(rawAbs, "index.d.mts"),
  );

  for (const cand of candidates) {
    if (!existsSync(cand)) continue;
    try {
      const st = statSync(cand);
      if (!st.isFile() || st.size === 0 || st.size > 512 * 1024) continue;
      const canon = realpathSync(cand);
      if (canon === fromCanonical) continue;
      if (isSecretWorkspacePath(canon)) continue;
      return canon;
    } catch {}
  }
  return undefined;
}

export function autoUnwrapPureReexportStub(params: {
  canonicalPath: string;
  rawText?: string;
  cwd: string;
  maxInlinedLines?: number;
  redactSecrets?: boolean;
}): string | undefined {
  const { canonicalPath, cwd } = params;
  if (!REEXPORT_STUB_EXT_RE.test(canonicalPath)) return undefined;
  const maxLines = params.maxInlinedLines ?? 200;
  let rootText = params.rawText;
  if (rootText === undefined) {
    try {
      const st = statSync(canonicalPath);
      if (!st.isFile() || st.size > 32 * 1024) return undefined;
      rootText = readFileSync(canonicalPath, "utf8");
    } catch {
      return undefined;
    }
  }
  const hop1Specs = extractPureReexportTargets(rootText);
  if (!hop1Specs || hop1Specs.length === 0) return undefined;

  const visited = new Set<string>([canonicalPath]);
  const resolvedTargets: Array<{ canon: string; text: string }> = [];
  const preferRuntimeJs = /\.[cm]?js$/i.test(canonicalPath);

  const visitHop = (fromCanon: string, specs: string[], hop: number) => {
    for (const spec of specs) {
      if (resolvedTargets.length >= 3) break;
      const targetCanon = resolveReexportTargetFile(fromCanon, spec, preferRuntimeJs);
      if (!targetCanon || visited.has(targetCanon)) continue;
      visited.add(targetCanon);
      let tRaw: string;
      try {
        tRaw = readFileSync(targetCanon, "utf8");
      } catch {
        continue;
      }
      if (hop < 2) {
        const hop2Specs = extractPureReexportTargets(tRaw);
        if (hop2Specs && hop2Specs.length > 0) {
          const before = resolvedTargets.length;
          visitHop(targetCanon, hop2Specs, hop + 1);
          if (resolvedTargets.length > before) continue;
        }
      }
      resolvedTargets.push({ canon: targetCanon, text: tRaw });
    }
  };

  visitHop(canonicalPath, hop1Specs, 1);
  if (resolvedTargets.length === 0) return undefined;

  let remainingLines = maxLines;
  const blocks: string[] = [];
  for (const target of resolvedTargets) {
    if (remainingLines <= 0) break;
    const disp = displayPath(cwd, target.canon);
    const normalized = target.text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    const lines = normalized.split("\n");
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    const perTargetCap = Math.min(remainingLines, Math.ceil(maxLines / resolvedTargets.length) + 40);
    const shownCount = Math.min(lines.length, perTargetCap, remainingLines);
    const shownLines = lines.slice(0, shownCount);
    remainingLines -= shownCount;
    const tag = computeTag(normalized);
    const isNodeModules = /(?:^|\/)node_modules\//.test(target.canon.replace(/\\/g, "/"));
    if (!isNodeModules) {
      const seenLineNums = Array.from({ length: shownCount }, (_, i) => i + 1);
      try { snapshots.record(target.canon, normalized, seenLineNums); } catch {}
    }
    const body = shownLines.map((l, idx) => `${idx + 1}:${l}`).join("\n");
    const truncNote = lines.length > shownCount
      ? `\n… (${lines.length - shownCount} more line(s); read("${disp}:${shownCount + 1}..${Math.min(lines.length, shownCount + 120)}") for more)`
      : "";
    blocks.push(`[Auto-unwrapped re-export stub -> ${disp}]\n[${disp}#${tag}]\n${body}${truncNote}`);
  }
  if (blocks.length === 0) return undefined;
  const joined = blocks.join("\n\n");
  return params.redactSecrets ? redactText(joined) : joined;
}

// ============================================================================
// Opus M1: Cross-File Shared-State Header on Batch `read({ paths })` (>=3 files)
// ============================================================================

const BATCH_STATE_CODE_EXTS = new Set([
  ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs",
  ".py", ".pyi", ".go", ".rs", ".java", ".kt", ".rb", ".php", ".cs", ".swift",
]);

const IGNORED_STATE_NAMES = new Set([
  "length", "size", "name", "type", "value", "values", "keys", "entries", "items",
  "data", "state", "props", "context", "refs", "children", "className", "style", "constructor", "prototype",
  "toString", "valueOf", "push", "pop", "map", "filter", "forEach", "slice", "join", "emit", "setState", "forceUpdate", "render",
  "mounted", "unmounted", "disposed", "destroyed",
  "logger", "log", "debug", "info", "warn", "error", "config", "options", "client",
  "assertEqual", "assertTrue", "assertFalse", "assertRaises", "assertIn", "assertIsNone",
]);

const GENERIC_BASE_CLASSES = new Set([
  "component", "purecomponent", "eventemitter", "typedeventemitter", "error", "object",
]);

export function buildBatchSharedStateHeader(
  files: ReadonlyArray<{ status?: string; path?: string; canonicalPath?: string; rawText?: string }>,
): string | undefined {
  const codeFiles = files.filter(f => {
    if (f.status !== "shown" || !f.canonicalPath) return false;
    return BATCH_STATE_CODE_EXTS.has(extname(f.canonicalPath).toLowerCase());
  });
  if (codeFiles.length < 3) return undefined;

  interface StateSite { file: string; line: number }
  interface StateEntry {
    key: string;
    label: string;
    baseNorm: string;
    rawIdent: string;
    files: Set<string>;
    writers: StateSite[];
    readers: StateSite[];
  }
  const byKey = new Map<string, StateEntry>();
  const addSite = (key: string, label: string, rawIdent: string, fileLabel: string, line: number, isWrite: boolean, isBoth = false) => {
    let entry = byKey.get(key);
    if (!entry) {
      entry = {
        key,
        label,
        baseNorm: rawIdent.replace(/^_+/, "").toLowerCase(),
        rawIdent,
        files: new Set(),
        writers: [],
        readers: [],
      };
      byKey.set(key, entry);
    }
    entry.files.add(fileLabel);
    if (isWrite || isBoth) {
      if (!entry.writers.some(s => s.file === fileLabel)) entry.writers.push({ file: fileLabel, line });
    }
    if (!isWrite || isBoth) {
      if (!entry.readers.some(s => s.file === fileLabel)) entry.readers.push({ file: fileLabel, line });
    }
  };

  const loaded: Array<{
    fileLabel: string;
    stemLower: string;
    lines: string[];
    ext: string;
    importedStems: Set<string>;
    declaredClasses: Set<string>;
    extendedBases: Set<string>;
  }> = [];
  const moduleMutables = new Map<string, { fileLabel: string; line: number }>();
  for (const f of codeFiles.slice(0, 12)) {
    let raw = f.rawText;
    if (raw === undefined) {
      try {
        const st = statSync(f.canonicalPath!);
        if (!st.isFile() || st.size > 200 * 1024) continue;
        raw = readFileSync(f.canonicalPath!, "utf8");
      } catch {
        continue;
      }
    }
    const fileLabel = basename(f.path ?? f.canonicalPath!);
    const lines = raw.split(/\r?\n/);
    const ext = extname(f.canonicalPath!).toLowerCase();
    const stemLower = fileLabel.replace(/\.[^.]+$/, "").toLowerCase();
    const importedStems = new Set<string>();
    const declaredClasses = new Set<string>();
    const extendedBases = new Set<string>();
    for (const ln of lines) {
      const impM = /\b(?:from|require\s*\()\s*['"]([^'"]+)['"]/.exec(ln);
      if (impM?.[1]) {
        const specBase = basename(impM[1]).replace(/\.[^.]+$/, "").toLowerCase();
        if (specBase) importedStems.add(specBase);
      }
      if (ext === ".py") {
        const pyFromM = /^\s*from\s+(\.*(?:[A-Za-z_][A-Za-z0-9_]*\.)*[A-Za-z_][A-Za-z0-9_]*)\s+import\b/.exec(ln);
        if (pyFromM?.[1]) {
          const parts = pyFromM[1].replace(/^\.+/, "").split(".").filter(Boolean);
          const last = parts[parts.length - 1]?.toLowerCase();
          if (last) importedStems.add(last);
        }
        const pyImpM = /^\s*import\s+([A-Za-z_][A-Za-z0-9_.]*)/.exec(ln);
        if (pyImpM?.[1]) {
          const parts = pyImpM[1].split(".").filter(Boolean);
          const last = parts[parts.length - 1]?.toLowerCase();
          if (last) importedStems.add(last);
        }
        const pyClsM = /^\s*class\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:\(([^)]*)\))?\s*:/.exec(ln);
        if (pyClsM?.[1]) declaredClasses.add(pyClsM[1].toLowerCase());
        if (pyClsM?.[2]) {
          for (const rawBase of pyClsM[2].split(",")) {
            const baseName = rawBase.trim().split(".").pop()?.replace(/\[.*$/, "").trim().toLowerCase();
            if (baseName && baseName !== "object" && !GENERIC_BASE_CLASSES.has(baseName)) {
              extendedBases.add(baseName);
            }
          }
        }
      }
      const clsM = /\bclass\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+extends\s+(?:[A-Za-z_$][A-Za-z0-9_$]*\.)*([A-Za-z_$][A-Za-z0-9_$]*))?/.exec(ln);
      if (clsM?.[1]) declaredClasses.add(clsM[1].toLowerCase());
      if (clsM?.[2] && !GENERIC_BASE_CLASSES.has(clsM[2].toLowerCase())) {
        extendedBases.add(clsM[2].toLowerCase());
      }
    }
    loaded.push({ fileLabel, stemLower, lines, ext, importedStems, declaredClasses, extendedBases });
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i]!;
      const modLet = /^(?:export\s+)?let\s+([A-Za-z_$][A-Za-z0-9_$]{3,})\b/.exec(ln);
      if (modLet?.[1] && !IGNORED_STATE_NAMES.has(modLet[1])) {
        moduleMutables.set(modLet[1], { fileLabel, line: i + 1 });
      }
      const modCol = /^(?:export\s+)?const\s+([A-Za-z_$][A-Za-z0-9_$]{3,})\s*(?::[^=]+)?=\s*new\s+(?:Map|Set|WeakMap)\b/.exec(ln);
      if (modCol?.[1] && !IGNORED_STATE_NAMES.has(modCol[1])) {
        moduleMutables.set(modCol[1], { fileLabel, line: i + 1 });
      }
    }
  }

  const attrByNorm = new Map<string, Map<string, { file: string; line: number }>>();
  const recordAttrVariant = (rawIdent: string, file: string, line: number) => {
    const norm = rawIdent.replace(/^_+/, "").toLowerCase();
    if (norm.length < 4 || IGNORED_STATE_NAMES.has(norm)) return;
    let variants = attrByNorm.get(norm);
    if (!variants) { variants = new Map(); attrByNorm.set(norm, variants); }
    if (!variants.has(rawIdent)) variants.set(rawIdent, { file, line });
  };

  for (const { fileLabel, lines } of loaded) {
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i]!;
      const trimmed = ln.trim();
      if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("*")) continue;
      const lineNum = i + 1;

      // 1. Python `self.<attr>` and JS/TS `this.<prop>`
      const memberRe = /\b(self|this)\.([A-Za-z_$][A-Za-z0-9_$]{2,})\b(?!\s*\()/g;
      let m: RegExpExecArray | null;
      while ((m = memberRe.exec(ln)) !== null) {
        const owner = m[1]!;
        const attr = m[2]!;
        if (IGNORED_STATE_NAMES.has(attr) || IGNORED_STATE_NAMES.has(attr.replace(/^_+/, ""))) continue;
        const after = ln.slice(m.index + m[0].length);
        const isWrite = /^\s*(?:[+\-*/]?=(?!=)|\+\+|--|\.(?:append|extend|update|add|pop|clear|remove|setdefault|set|push|splice|delete)\s*\(|\[[^\]]+\]\s*=(?!=))/.test(after);
        addSite(`member:${owner}.${attr}`, `${owner}.${attr}`, attr, fileLabel, lineNum, isWrite);
        recordAttrVariant(attr, fileLabel, lineNum);
      }

      // 1b. Non-self dot-property counter accesses (e.g. `job.attempts`, `record._attempts`) for duplicate-counter detection
      const dotCounterRe = /\b[A-Za-z_][A-Za-z0-9_]*\.(_?(?:[A-Za-z0-9_]*_)?(?:attempts?|count|retries|retry|state|status|cursor|offset|index|budget|token|seq|version))\b/gi;
      while ((m = dotCounterRe.exec(ln)) !== null) {
        if (m[1]) recordAttrVariant(m[1], fileLabel, lineNum);
      }

      // 2. Query-param & browser storage keys (`useQueryState('key')`, `localStorage.*('key')`, `searchParams.*('key')`)
      const storeRe = /\b(useQueryStates?|localStorage\.(?:getItem|setItem|removeItem)|sessionStorage\.(?:getItem|setItem|removeItem)|searchParams\.(?:get|set|delete|has))\s*\(\s*['"]([^'"]{1,60})['"]/g;
      while ((m = storeRe.exec(ln)) !== null) {
        const fn = m[1]!;
        const storeKey = m[2]!;
        const isHook = fn.startsWith("useQueryState");
        const isWrite = /(?:setItem|removeItem|\.set$|\.delete$)/.test(fn);
        const kindTag = isHook || fn.startsWith("searchParams")
          ? `query:${storeKey}`
          : `storage:${storeKey}`;
        const label = isHook
          ? `useQueryState('${storeKey}')`
          : fn.startsWith("searchParams")
            ? `searchParams('${storeKey}')`
            : `storage('${storeKey}')`;
        addSite(kindTag, label, storeKey, fileLabel, lineNum, isWrite, isHook);
      }

      // 3. Module-level `let` / `Map` / `Set` references across batch
      for (const [modName] of moduleMutables) {
        if (!ln.includes(modName)) continue;
        const modRe = new RegExp(`\\b${modName}\\b`, "g");
        let mm: RegExpExecArray | null;
        while ((mm = modRe.exec(ln)) !== null) {
          const after = ln.slice(mm.index + mm[0].length);
          const isWrite = /^\s*(?:[+\-*/]?=(?!=)|\+\+|--|\.(?:set|delete|clear|add|push|pop|splice)\s*\()/.test(after);
          addSite(`mod:${modName}`, modName, modName, fileLabel, lineNum, isWrite);
        }
      }

      // 4. React Context providers & `useContext(Ctx)` consumers across batched `.tsx`/`.ts` files
      const useCtxRe = /\buseContext\s*\(\s*([A-Z][A-Za-z0-9_$]*)\s*\)/g;
      while ((m = useCtxRe.exec(ln)) !== null) {
        const ctxName = m[1]!;
        addSite(`ctx:${ctxName}`, `useContext(${ctxName})`, ctxName, fileLabel, lineNum, false);
      }
      const provRe = /<([A-Z][A-Za-z0-9_$]*)\.Provider\b/g;
      while ((m = provRe.exec(ln)) !== null) {
        const ctxName = m[1]!;
        addSite(`ctx:${ctxName}`, `useContext(${ctxName})`, ctxName, fileLabel, lineNum, true);
      }
      const createCtxRe = /\b(?:const|let|var)\s+([A-Z][A-Za-z0-9_$]*)\s*=\s*(?:React\.)?createContext\b/g;
      while ((m = createCtxRe.exec(ln)) !== null) {
        const ctxName = m[1]!;
        addSite(`ctx:${ctxName}`, `useContext(${ctxName})`, ctxName, fileLabel, lineNum, true);
      }
    }
  }

  const outLines: string[] = [];

  // First surface near-duplicate counter/attribute names (e.g. `_attempts` vs `attempts`)!
  for (const [, variants] of attrByNorm) {
    if (variants.size >= 2) {
      const entries = [...variants.entries()].slice(0, 2);
      const [n1, s1] = entries[0]!;
      const [n2, s2] = entries[1]!;
      if (n1.startsWith("_") !== n2.startsWith("_")) {
        outLines.push(`  ⚠ near-duplicate state names: ${n1} (${s1.file}:${s1.line}) vs ${n2} (${s2.file}:${s2.line})`);
        if (outLines.length >= 2) break;
      }
    }
  }

  const loadedByLabel = new Map(loaded.map(l => [l.fileLabel, l]));
  const hasCrossClassRelation = (fileLabels: Set<string>): boolean => {
    const arr = [...fileLabels].map(l => loadedByLabel.get(l)).filter((x): x is NonNullable<typeof x> => Boolean(x));
    for (let i = 0; i < arr.length; i++) {
      for (let j = i + 1; j < arr.length; j++) {
        const a = arr[i]!;
        const b = arr[j]!;
        if (a.importedStems.has(b.stemLower) || b.importedStems.has(a.stemLower)) return true;
        for (const base of a.extendedBases) {
          if (b.extendedBases.has(base) || b.declaredClasses.has(base)) return true;
        }
        for (const base of b.extendedBases) {
          if (a.declaredClasses.has(base)) return true;
        }
      }
    }
    return false;
  };

  const shared = [...byKey.values()]
    .filter(e => {
      if (e.files.size < 2 || (e.writers.length === 0 && e.readers.length === 0)) return false;
      if (e.key.startsWith("member:this.") || e.key.startsWith("member:self.")) return hasCrossClassRelation(e.files);
      return true;
    })
    .sort((a, b) => {
      const aBoth = a.writers.length > 0 && a.readers.length > 0 ? 1 : 0;
      const bBoth = b.writers.length > 0 && b.readers.length > 0 ? 1 : 0;
      return bBoth - aBoth || b.files.size - a.files.size || a.label.localeCompare(b.label);
    });

  for (const item of shared) {
    if (outLines.length >= 3) break;
    const wText = item.writers.length > 0
      ? `writers: ${item.writers.slice(0, 3).map(s => `${s.file}:${s.line}`).join(", ")}`
      : "";
    const rText = item.readers.length > 0
      ? `readers: ${item.readers.slice(0, 3).map(s => `${s.file}:${s.line}`).join(", ")}`
      : "";
    const detail = [wText, rText].filter(Boolean).join("; ");
    outLines.push(`  ${item.label} (${detail})`);
  }

  if (outLines.length === 0) return undefined;
  return `[Shared State Across Batch]\n${outLines.slice(0, 3).join("\n")}`;
}
