// Connected Context Slicer (`read({ path, connect: true })` & codemode `code.slice(...)`)
// and compact `<=260`-token `[Connected]` symbol footer.
// Delegates warm neighbor discovery to `pi-nav` `graph.sqlite` (`op: "connected"`),
// single-file workspace imports & 1-hop field types to `edges-footer.ts`, and ADR/docs to `doc-code-index.ts`.
// Registers EVERY delivered (and elided) file interval in `SnapshotStore` + `seen`/`__seen`.

import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { buildStateMap } from "./state-map.ts";
import { extractBlockSymbolInfo, resolveStructuralBlocks } from "./structural-block-resolver.ts";
import { buildFactualBoundaryInventory } from "./boundary-inventory.ts";
import { queryHumanWhyArcs } from "./human-why-arcs.ts";
import {
  CODE_EDGE_EXTS, escapeRegExp, findBalancedTypeLines, findDirectImportersFast,
  findSiblingTestFile, HIGH_PRIORITY_CODE_DIRS, JS_TS_EXTS, LOW_PRIORITY_DIRS, PI_NAV_RESOLVE_EXTS,
  PRIMITIVE_TYPES, resolveLocalTypeDefs, resolveOutgoingWorkspaceImports,
  type OutgoingImportItem, type OutgoingImportSymbolSpan,
} from "./edges-footer.ts";
import { graphCallers, parseTargetSpec, type GraphCallersResult } from "./graph-primitives.ts";
import { referenceTokenCount } from "./harness-result.ts";
import { createMarkdownFrontmatterExposureState, MARKDOWN_FRONTMATTER_BUDGET, type MarkdownFrontmatterExposureState } from "./markdown-frontmatter.ts";
import { canonicalExistingPath, displayPath, resolvePath } from "./path-resolve.ts";
import { callPiNav, graphQueryWithPiNav, scheduleBackgroundGraphWarmup, type PiNavCaller } from "./pi-nav-native.ts";
import { detectProjectRoot } from "./project-root.ts";
import { formatHeader, formatNumberedLines, renderRead, splitPathSelector, type Interval, type ReadExactResult } from "./read-renderer.ts";
import { getSessionSeenLedger, type SessionSeenLedger } from "./session-seen-ledger.ts";
import { computeDigest, computeTag, snapshots, type SnapshotBlock } from "./snapshot-store.ts";
import { blankOutStringsAndComments } from "./source-mask.ts";
import { normalizeToLF, splitLogicalLines, stripBom } from "./text-normalize.ts";

const execFileP = promisify(execFile);

export interface SeenAuthorityRecord {
  path: string; canonicalPath: string; tag: string; digest: string;
  intervals: Interval[]; blocks?: SnapshotBlock[];
}
export interface SliceNeighborItem {
  kind: "types" | "callers" | "tests" | "docs";
  path: string; canonicalPath: string; hash?: string; intervals?: Interval[];
  symbol?: string; text?: string; elided?: boolean; pointer?: string;
}

export interface ExternalPackageApiSymbol {
  name: string;
  kind: string;
  definedIn: string;
  startLine: number;
  endLine: number;
  hops: number;
  doc?: string;
  signature: string;
}

export interface ExternalPackageApiCard {
  package: string;
  version?: string;
  entryDts?: string;
  resolvedSymbols: ExternalPackageApiSymbol[];
  card: string;
  lineCount: number;
  elapsedMs: number;
}
export interface ConnectedSliceResult {
  ok: boolean; path?: string; canonicalPath?: string; hash?: string; error?: string;
  primary?: {
    path: string; canonicalPath: string; hash?: string; intervals?: Interval[];
    complete?: boolean; summarized?: boolean; full?: boolean; text: string;
  };
  imports: SliceNeighborItem[]; callers: SliceNeighborItem[];
  siblingTest?: SliceNeighborItem;
  seenPointers: string[]; seen: SeenAuthorityRecord[]; __seen: SeenAuthorityRecord[]; text: string;
}
export interface ConnectedSliceRequest {
  cwd: string; spec?: string; path?: string; symbol?: string; fresh?: boolean; dedupe?: "session" | "none";
  maxImports?: number; maxCallers?: number; budgetTokens?: number; sessionId?: string;
  branchEntries?: readonly any[]; signal?: AbortSignal; callNative?: PiNavCaller;
  frontmatterExposureState?: MarkdownFrontmatterExposureState; inCodemode?: boolean; ledger?: SessionSeenLedger;
}

interface LocalImportCandidate { canonicalPath: string; display: string; symbols: OutgoingImportSymbolSpan[]; priority: number; }
interface NativeConnectedResponse {
  [key: string]: unknown;
  found?: boolean;
  types?: Array<{ path: string; kind: string; name: string; signature?: string; startLine: number; endLine: number; edgeKind?: string }>;
  helpers?: Array<{ path: string; kind?: string; name: string; startLine?: number; endLine?: number }>;
  callers?: Array<{ path: string; line: number; symbol?: string | null; preview?: string; role?: string }>;
}

const TEST_PATH_RE = /(?:^|\/)(?:__tests__|tests?|spec|fixtures|testdata)\/|(?:\.|_)(?:test|spec)\.[^.]+$|_test\.go$/i;
const isTestPath = (p: string) => TEST_PATH_RE.test(p.replace(/\\/g, "/"));

async function readGitHead(root: string): Promise<string | undefined> {
  try { return String((await execFileP("git", ["rev-parse", "HEAD"], { cwd: root, timeout: 1_500 })).stdout ?? "").trim() || undefined; } catch { return undefined; }
}

function fileDigestAndMeta(canonicalPath: string): { normalized: string; lines: string[]; digest: string; tag: string } | undefined {
  try {
    const normalized = normalizeToLF(stripBom(readFileSync(canonicalPath, "utf8")).text);
    return { normalized, lines: splitLogicalLines(normalized).lines, digest: computeDigest(normalized), tag: computeTag(normalized) };
  } catch { return undefined; }
}

function findSameFileTypeDeclarations(
  lines: readonly string[],
  ext: string,
  explicitlyImportedNames: ReadonlySet<string>,
): Map<string, { startLine: number; endLine: number }> {
  const out = new Map<string, { startLine: number; endLine: number }>();
  const declRe = ext === ".go"
    ? /^\s*type\s+([A-Za-z_][A-Za-z0-9_]*)\b/
    : ext === ".rs"
      ? /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|type)\s+([A-Za-z_][A-Za-z0-9_]*)\b/
      : /^\s*(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(?:interface|type|class|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/;
  for (let i = 0; i < lines.length; i++) {
    const m = declRe.exec(lines[i]!);
    if (!m?.[1]) continue;
    const name = m[1];
    if (explicitlyImportedNames.has(name) || out.has(name)) continue;
    const span = findBalancedTypeLines(lines as string[], i, 24);
    out.set(name, span);
  }
  return out;
}

function makeContainmentGuard(projectRoot: string): { canonicalRoot: string; isContained: (cand: string) => boolean } {
  let canonicalRoot = projectRoot;
  try { canonicalRoot = canonicalExistingPath(projectRoot); } catch {}
  return {
    canonicalRoot,
    isContained: cand => { const r = relative(canonicalRoot, cand); return r !== ".." && !r.startsWith("../") && !r.startsWith("..\\") && !isAbsolute(r); },
  };
}

const BUILTIN_WRAPPER_TYPES = new Set([
  "Promise", "PromiseLike", "Array", "ReadonlyArray", "Record", "Set", "Map", "WeakMap", "WeakSet",
  "Partial", "Required", "Readonly", "Pick", "Omit", "Exclude", "Extract", "NonNullable",
  "ReturnType", "Parameters", "Awaited", "Iterable", "AsyncIterable", "Iterator", "Generator",
  "AsyncGenerator", "Result", "Option", "Vec", "Box", "Arc", "Rc", "Pin", "Future", "Self",
  "Optional", "List", "Dict", "Tuple", "Union", "Any", "Callable", "Sequence",
  "Error", "Buffer", "Date", "RegExp", "URL", "AbortSignal", "Uint8Array", "Function", "Object",
]);
const EXTRA_LOW_PRIORITY_DIRS = new Set([...LOW_PRIORITY_DIRS, "eval", "evals", "fixtures"]);

const UBIQUITOUS_REACT_PRIMITIVES = new Set([
  "React", "Fragment", "StrictMode", "Suspense", "useState", "useEffect", "useLayoutEffect",
  "useMemo", "useCallback", "useRef", "useReducer", "useId", "useTransition", "useDeferredValue",
  "forwardRef", "memo", "lazy", "createElement", "cloneElement", "Children", "ReactNode",
  "ReactElement", "FC", "PropsWithChildren", "CSSProperties", "ChangeEvent", "FormEvent",
  "MouseEvent", "KeyboardEvent", "SyntheticEvent", "ComponentProps", "HTMLAttributes",
]);

function extractExternalPackageImportSpecs(
  sourceText: string,
  ext: string,
  usedIdents: Set<string>,
  workspaceSpecifiers: Set<string>,
): Array<{ specifier: string; symbols: string[] }> {
  if (!JS_TS_EXTS.has(ext)) return [];
  const byPkg = new Map<string, string[]>();
  const importRe = /^\s*import\s+(?:type\s+)?([\s\S]*?)\s+from\s+['"]([^'"]+)['"]\s*;?/gm;
  let m: RegExpExecArray | null;
  while ((m = importRe.exec(sourceText)) !== null) {
    const clause = m[1]?.trim() ?? "";
    const specifier = m[2]?.trim() ?? "";
    if (!specifier || specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("#")) continue;
    if (specifier.startsWith("node:") || specifier.startsWith("@/") || specifier.startsWith("~/")) continue;
    if (workspaceSpecifiers.has(specifier)) continue;

    const picked: string[] = [];
    const braceM = /\{([\s\S]*?)\}/.exec(clause);
    if (braceM?.[1]) {
      for (const part of braceM[1].split(",")) {
        const cleaned = part.replace(/^\s*type\s+/, "").trim();
        if (!cleaned) continue;
        const asParts = cleaned.split(/\s+as\s+/);
        const orig = asParts[0]?.trim() ?? "";
        const local = (asParts[1] ?? orig).trim();
        if (!orig || orig === "*") continue;
        if (usedIdents.size > 0 && !usedIdents.has(local) && !usedIdents.has(orig)) continue;
        if ((specifier === "react" || specifier === "react-dom") && UBIQUITOUS_REACT_PRIMITIVES.has(orig)) continue;
        if (!picked.includes(orig)) picked.push(orig);
      }
    } else if (!clause.startsWith("*")) {
      const defName = clause.split(",")[0]?.trim() ?? "";
      if (defName && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(defName)) {
        if ((usedIdents.size === 0 || usedIdents.has(defName)) && !(specifier === "react" && defName === "React")) {
          picked.push("default");
        }
      }
    }
    if (picked.length > 0) {
      const existing = byPkg.get(specifier) ?? [];
      for (const s of picked) if (!existing.includes(s)) existing.push(s);
      byPkg.set(specifier, existing);
    }
  }
  return [...byPkg.entries()].slice(0, 3).map(([specifier, symbols]) => ({ specifier, symbols: symbols.slice(0, 4) }));
}

/** Resolve compact `<10ms` external `node_modules` `.d.ts` API cards via native `pi_nav_resolve_declaration`. */
export async function resolveExternalPackageApiCards(params: {
  canonicalRoot: string;
  canonicalPath: string;
  sourceText: string;
  ext: string;
  usedIdents: Set<string>;
  workspaceSpecifiers?: Set<string>;
  maxLinesPerPkg?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  callNative?: PiNavCaller;
}): Promise<ExternalPackageApiCard[]> {
  if (params.signal?.aborted) return [];
  const specs = extractExternalPackageImportSpecs(
    params.sourceText,
    params.ext,
    params.usedIdents,
    params.workspaceSpecifiers ?? new Set<string>(),
  );
  if (specs.length === 0) return [];
  const callNative = params.callNative ?? callPiNav;
  const cards = await Promise.all(
    specs.map(async ({ specifier, symbols }) => {
      try {
        const output = await callNative({
          root: params.canonicalRoot,
          operation: "pi_nav_resolve_declaration",
          args: {
            package: specifier,
            symbols,
            fromFile: params.canonicalPath,
            maxLines: params.maxLinesPerPkg ?? 20,
          },
          timeoutMs: params.timeoutMs ?? 120,
          signal: params.signal,
        });
        const d = output?.structured?.data as Record<string, unknown> | undefined;
        if (!d || d.ok !== true || !Array.isArray(d.resolvedSymbols) || d.resolvedSymbols.length === 0) {
          return undefined;
        }
        return {
          package: String(d.package ?? specifier),
          ...(typeof d.version === "string" ? { version: d.version } : {}),
          ...(typeof d.entryDts === "string" ? { entryDts: d.entryDts } : {}),
          resolvedSymbols: d.resolvedSymbols as ExternalPackageApiSymbol[],
          card: String(d.card ?? ""),
          lineCount: Number(d.lineCount ?? 0),
          elapsedMs: Number(d.elapsedMs ?? 0),
        } satisfies ExternalPackageApiCard;
      } catch {
        return undefined;
      }
    }),
  );
  return cards.filter((c): c is ExternalPackageApiCard => Boolean(c));
}

function compactExternalApiOneLiner(pkg: string, sym: ExternalPackageApiSymbol): string {
  const firstSigLine = (sym.signature.split("\n")[0] ?? "").trim().replace(/\s+/g, " ");
  const docSuffix = sym.doc ? ` // ${sym.doc}` : "";
  const combined = `pkg: ${pkg}::${sym.name} — ${firstSigLine}${docSuffix}`;
  return combined.length > 150 ? `${combined.slice(0, 147)}...` : combined;
}

function callerPriorityTier(relPath: string, isTest: boolean): number {
  if (isTest) return 3;
  const segs = relPath.replace(/\\/g, "/").toLowerCase().split("/").filter(Boolean);
  const dirSegs = segs.slice(0, -1);
  if (dirSegs.some(s => EXTRA_LOW_PRIORITY_DIRS.has(s))) return 2;
  if (dirSegs.some(s => HIGH_PRIORITY_CODE_DIRS.has(s))) return 0;
  return 1;
}

function findMatchingParenEnd(src: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i];
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function extractPrimarySliceRefs(primaryText: string, ext: string) {
  const codeLines = primaryText.split("\n").map(l => /^\d+:(.*)$/.exec(l)?.[1]).filter((l): l is string => l !== undefined);
  const masked = blankOutStringsAndComments(codeLines.length ? codeLines.join("\n") : primaryText, ext);
  const idents = new Set([...masked.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\b/g)].map(m => m[1]!));
  const seenMa = new Set<string>();
  const memberAccesses: Array<{ base: string; member: string }> = [];
  for (const m of masked.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
    const k = `${m[1]}.${m[2]}`;
    if (!seenMa.has(k)) { seenMa.add(k); memberAccesses.push({ base: m[1]!, member: m[2]! }); }
  }
  const paramTypes = new Map<string, { pkg?: string; typeName: string }>();
  const returnTypes = new Set<string>();
  const sigSlice = masked.slice(0, Math.min(masked.length, 1600));
  const openParen = sigSlice.indexOf("(");
  const closeParen = openParen >= 0 ? findMatchingParenEnd(sigSlice, openParen) : -1;
  const paramList = openParen >= 0 && closeParen > openParen
    ? sigSlice.slice(openParen + 1, closeParen)
    : (sigSlice.split("{")[0] ?? "");
  const paramRe = ext === ".go"
    ? /\b([a-zA-Z_]\w*)\s+(?:\[\])?\*?(?:([a-zA-Z_]\w*)\.)?([A-Z][A-Za-z0-9_]*)\b/g
    : JS_TS_EXTS.has(ext)
      ? /\b([a-zA-Z_$]\w*)\??\s*:\s*(?:readonly\s+)?(?:([a-zA-Z_$]\w*)\.)?([A-Z][A-Za-z0-9_]*)\b/g
      : ext === ".rs"
        ? /\b([a-zA-Z_]\w*)\s*:\s*&?(?:mut\s+)?(?:([a-zA-Z_]\w*)::)?([A-Z][A-Za-z0-9_]*)\b/g
        : undefined;
  if (paramRe) {
    for (const m of paramList.matchAll(paramRe)) {
      if (m[1] && m[3] && !PRIMITIVE_TYPES.has(m[3]) && !BUILTIN_WRAPPER_TYPES.has(m[3]) && !(ext === ".go" && m[2] === "context" && m[3] === "Context")) {
        if (!paramTypes.has(m[1])) paramTypes.set(m[1], { ...(m[2] ? { pkg: m[2] } : {}), typeName: m[3] });
      }
    }
  }
  if (closeParen > 0) {
    const afterParen = sigSlice.slice(closeParen + 1);
    const retSegment = (afterParen.split(/\{|=>/)[0] ?? "").trim();
    const hasReturnAnnotation = JS_TS_EXTS.has(ext)
      ? retSegment.startsWith(":")
      : (ext === ".rs" || ext === ".py" || ext === ".pyi")
        ? retSegment.includes("->")
        : ext === ".go"
          ? retSegment.length > 0
          : false;
    if (hasReturnAnnotation) {
      let rIdx = 0;
      for (const m of retSegment.matchAll(/(?:([a-zA-Z_$]\w*)(?:\.|::))?\b([A-Z][A-Za-z0-9_]*)\b/g)) {
        const pkg = m[1];
        const typeName = m[2]!;
        if (PRIMITIVE_TYPES.has(typeName) || BUILTIN_WRAPPER_TYPES.has(typeName)) continue;
        if (ext === ".go" && pkg === "context" && typeName === "Context") continue;
        returnTypes.add(typeName);
        paramTypes.set(`__return_${rIdx++}`, { ...(pkg ? { pkg } : {}), typeName });
      }
    }
  }
  return { idents, memberAccesses, paramTypes, returnTypes };
}

function recordDeliveredRead(read: ReadExactResult, ledger: SessionSeenLedger, seenList: SeenAuthorityRecord[], fullDelivered = false): void {
  if (!read.canonicalPath || !read.tag || !read.digest || !read.intervals?.length) return;
  ledger.record({ canonicalPath: read.canonicalPath, displayPath: read.displayPath ?? read.canonicalPath, digest: read.digest, tag: read.tag, intervals: read.intervals, fullDelivered });
  const existing = seenList.find(s => s.canonicalPath === read.canonicalPath && s.digest === read.digest);
  if (existing) {
    existing.intervals = [...existing.intervals, ...read.intervals];
    if (read.blocks?.length) existing.blocks = [...(existing.blocks ?? []), ...read.blocks];
  } else {
    seenList.push({
      path: read.displayPath ?? read.canonicalPath, canonicalPath: read.canonicalPath,
      tag: read.tag, digest: read.digest, intervals: [...read.intervals],
      ...(read.blocks?.length ? { blocks: [...read.blocks] } : {}),
    });
  }
}

export async function buildConnectedSlice(request: ConnectedSliceRequest): Promise<ConnectedSliceResult> {
  const cwd = request.cwd;
  const rawSpec = (request.spec ?? request.path ?? "").trim();
  if (!rawSpec) return { ok: false, imports: [], callers: [], seenPointers: [], seen: [], __seen: [], text: "code.slice failed: path or spec is required.", error: "path or spec is required" };
  const effectiveSpec = request.symbol && !rawSpec.includes(":") ? `${rawSpec}::${request.symbol.trim()}` : rawSpec;
  const frontmatterExposureState = request.frontmatterExposureState ?? createMarkdownFrontmatterExposureState();
  const ledger = request.ledger ?? getSessionSeenLedger(request.sessionId);
  const dedupe: "session" | "none" = request.dedupe === "none" ? "none" : "session";
  const fresh = request.fresh === true;
  const parsedSpec = splitPathSelector(effectiveSpec);
  const isSymSpec = Boolean(request.symbol || (parsedSpec.selector && !/^L?\d+/i.test(parsedSpec.selector)));
  const maxImports = Math.max(0, Math.min(10, request.maxImports ?? (isSymSpec ? 3 : 4)));
  const maxCallers = Math.max(0, Math.min(8, request.maxCallers ?? 3));
  const budgetTokens = Math.max(2_000, request.budgetTokens ?? (request.inCodemode ? 32_000 : 12_000));
  if (request.branchEntries) ledger.syncBranchCompressMarker(request.branchEntries);

  let primaryRead: ReadExactResult;
  try {
    primaryRead = await renderRead({ cwd, path: effectiveSpec, signal: request.signal, frontmatterExposureState, frontmatterMaxBytes: MARKDOWN_FRONTMATTER_BUDGET, inCodemode: request.inCodemode });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { ok: false, path: rawSpec, imports: [], callers: [], seenPointers: [], seen: [], __seen: [], text: msg, error: msg };
  }

  const primaryCanonical = primaryRead.canonicalPath;
  const primaryDisplay = primaryRead.displayPath ?? parsedSpec.filePath;
  const seen: SeenAuthorityRecord[] = [];
  const seenPointers: string[] = [];
  if (!primaryCanonical || primaryRead.isDirectory || primaryRead.image) {
    return {
      ok: true, path: primaryDisplay, canonicalPath: primaryCanonical, hash: primaryRead.tag,
      primary: primaryCanonical ? { path: primaryDisplay, canonicalPath: primaryCanonical, hash: primaryRead.tag, intervals: primaryRead.intervals, complete: primaryRead.complete, summarized: primaryRead.summarized, full: primaryRead.full, text: primaryRead.text } : undefined,
      imports: [], callers: [], seenPointers: [], seen: [], __seen: [], text: primaryRead.text,
    };
  }

  const projectRoot = detectProjectRoot(primaryCanonical).root;
  const { canonicalRoot, isContained } = makeContainmentGuard(projectRoot);
  const gitHead = await readGitHead(projectRoot);
  if (gitHead) ledger.syncGitHead(gitHead);
  const primaryFull = Boolean(primaryRead.complete === true && !primaryRead.summarized && primaryRead.lineCount !== undefined
    && primaryRead.intervals?.length === 1 && primaryRead.intervals[0]!.start === 1 && primaryRead.intervals[0]!.end >= primaryRead.lineCount);
  recordDeliveredRead(primaryRead, ledger, seen, primaryFull);

  const symbolHint = request.symbol?.trim()
    || (parsedSpec.selector && !/^L?\d+/i.test(parsedSpec.selector) && !parsedSpec.selector.includes("/") ? parsedSpec.selector.split(",")[0]?.trim() : undefined);
  let usedTokens = referenceTokenCount(primaryRead.text);
  const sectionBlocks: string[] = [primaryRead.text];

  const tryReadNeighbor = async (opts: { kind: SliceNeighborItem["kind"]; canonicalPath: string; display: string; startLine: number; endLine: number; symbol?: string; heading: string }): Promise<SliceNeighborItem | undefined> => {
    if (!isContained(opts.canonicalPath)) return undefined;
    const meta = fileDigestAndMeta(opts.canonicalPath);
    if (!meta || meta.lines.length === 0) return undefined;
    const clampedStart = Math.max(1, Math.min(meta.lines.length, opts.startLine));
    const clampedEnd = Math.max(clampedStart, Math.min(meta.lines.length, opts.endLine));
    if (clampedEnd < clampedStart) return undefined;

    const check = ledger.checkNeighbor({ canonicalPath: opts.canonicalPath, digest: meta.digest, start: clampedStart, end: clampedEnd, fresh, dedupe });
    if (check.elide && check.pointer) {
      if (!seenPointers.includes(check.pointer)) seenPointers.push(check.pointer);
      if (!snapshots.byTag(opts.canonicalPath, meta.tag)) {
        const lineNums: number[] = [];
        for (let l = clampedStart; l <= clampedEnd; l++) lineNums.push(l);
        snapshots.record(opts.canonicalPath, meta.normalized, lineNums);
      }
      return { kind: opts.kind, path: opts.display, canonicalPath: opts.canonicalPath, hash: meta.tag, intervals: [{ start: clampedStart, end: clampedEnd }], symbol: opts.symbol, elided: true, pointer: check.pointer };
    }
    let neighborRead: ReadExactResult;
    try { neighborRead = await renderRead({ cwd, path: `${opts.display}:${clampedStart}..${clampedEnd}`, signal: request.signal, frontmatterExposureState, frontmatterMaxBytes: MARKDOWN_FRONTMATTER_BUDGET, inCodemode: request.inCodemode }); } catch { return undefined; }
    const blockText = `--- ${opts.heading} ---\n${neighborRead.text}`;
    const blockTokens = referenceTokenCount(blockText);
    if (usedTokens + blockTokens > budgetTokens) return undefined;
    usedTokens += blockTokens;
    sectionBlocks.push(blockText);
    recordDeliveredRead(neighborRead, ledger, seen, clampedStart === 1 && clampedEnd >= meta.lines.length);
    return { kind: opts.kind, path: neighborRead.displayPath ?? opts.display, canonicalPath: opts.canonicalPath, hash: neighborRead.tag ?? meta.tag, intervals: neighborRead.intervals ?? [{ start: clampedStart, end: clampedEnd }], symbol: opts.symbol, text: neighborRead.text, elided: false };
  };

  // Warm `graph.sqlite` connected query (types + helpers + callers in 1 call)
  const relTarget = relative(canonicalRoot, primaryCanonical).replace(/\\/g, "/");
  let nativeConnected: (NativeConnectedResponse & { ready: boolean }) | undefined;
  if (relTarget && !relTarget.startsWith("..") && !request.signal?.aborted) {
    nativeConnected = await graphQueryWithPiNav<NativeConnectedResponse>({
      root: canonicalRoot, op: "connected", target: symbolHint ? `${relTarget}:${symbolHint}` : relTarget,
      limit: Math.max(12, maxImports * 3, maxCallers * 4), signal: request.signal, timeoutMs: 400, callNative: request.callNative,
    });
    if (nativeConnected?.ready === false) scheduleBackgroundGraphWarmup(canonicalRoot);
  }

  // 2. Imported types & helpers (warm graph + resolveOutgoingWorkspaceImports + shared 1-hop field types)
  const imports: SliceNeighborItem[] = [];
  const ext = extname(primaryCanonical).toLowerCase();
  const primaryRefs = extractPrimarySliceRefs(primaryRead.text, ext);
  const importCandidates: LocalImportCandidate[] = [];
  const addedKeys = new Set<string>();
  const pushCand = (cand: LocalImportCandidate) => {
    const key = `${cand.canonicalPath}::${cand.symbols.map(s => s.name).sort().join(",")}`;
    if (!addedKeys.has(key)) { addedKeys.add(key); importCandidates.push(cand); }
  };

  if (maxImports > 0 && nativeConnected?.ready === true && nativeConnected.found) {
    for (const t of nativeConnected.types ?? []) {
      try {
        const canon = canonicalExistingPath(resolve(canonicalRoot, t.path));
        if (canon !== primaryCanonical && isContained(canon)) {
          pushCand({ canonicalPath: canon, display: displayPath(cwd, canon), symbols: [{ name: t.name, startLine: t.startLine, endLine: t.endLine, typeOnly: true }], priority: t.edgeKind === "field_access" ? 10 : t.edgeKind === "type_ref" ? 8 : 5 });
        }
      } catch {}
    }
    for (const h of nativeConnected.helpers ?? []) {
      try {
        const canon = canonicalExistingPath(resolve(canonicalRoot, h.path));
        if (canon !== primaryCanonical && isContained(canon)) {
          pushCand({ canonicalPath: canon, display: displayPath(cwd, canon), symbols: [{ name: h.name, startLine: h.startLine, endLine: h.endLine }], priority: 4 });
        }
      } catch {}
    }
  }

  let outgoingItems: OutgoingImportItem[] = [];
  if (maxImports > 0) {
    if (ext !== ".go" || (!symbolHint && importCandidates.length === 0)) {
      outgoingItems = await resolveOutgoingWorkspaceImports({ cwd, canonicalPath: primaryCanonical, projectRoot, signal: request.signal, timeoutMs: 5_000, callNative: request.callNative });
      const byCanon = new Map<string, LocalImportCandidate>();
      for (const item of outgoingItems) {
        if (item.canonicalPath === primaryCanonical || !isContained(item.canonicalPath)) continue;
        const spans: OutgoingImportSymbolSpan[] = item.symbolSpans?.length ? item.symbolSpans : item.symbols.map(name => ({ name }));
        const scoped = symbolHint ? spans.filter(s => primaryRefs.idents.has(s.name) || Boolean(s.localName && primaryRefs.idents.has(s.localName))) : spans;
        if (symbolHint && scoped.length === 0) continue;
        let cand = byCanon.get(item.canonicalPath);
        if (!cand) { cand = { canonicalPath: item.canonicalPath, display: displayPath(cwd, item.canonicalPath), symbols: [], priority: ext === ".go" ? 1 : 5 }; byCanon.set(item.canonicalPath, cand); }
        for (const s of scoped) if (!cand.symbols.some(x => x.name === s.name)) cand.symbols.push(s);
      }
      for (const c of byCanon.values()) pushCand(c);
    }
    if ((ext === ".go" && importCandidates.length < maxImports) || (ext !== ".go" && primaryRefs.paramTypes.size > 0)) {
      for (const d of resolveLocalTypeDefs({ canonicalPath: primaryCanonical, projectRoot, ext, paramTypes: primaryRefs.paramTypes, memberAccesses: primaryRefs.memberAccesses, idents: primaryRefs.idents, outgoingItems, includeGoSiblings: ext === ".go" })) {
        if (isContained(d.canonicalPath)) {
          pushCand({ canonicalPath: d.canonicalPath, display: displayPath(cwd, d.canonicalPath), symbols: [{ name: d.typeName, startLine: d.startLine, endLine: d.endLine, typeOnly: true }], priority: ext === ".go" ? d.priority : Math.min(d.priority, 9) });
        }
      }
    }
  }

  importCandidates.sort((a, b) => {
    const score = (c: LocalImportCandidate) => c.priority + (c.symbols.some(s => s.typeOnly) ? 2 : 0) + (c.symbols.length ? 1 : 0);
    return score(b) - score(a) || a.display.localeCompare(b.display);
  });

  for (const cand of importCandidates.slice(0, maxImports)) {
    if (request.signal?.aborted) break;
    const meta = fileDigestAndMeta(cand.canonicalPath);
    const resolvedSyms = cand.symbols.map(sym => {
      if (sym.startLine && sym.endLine) return { name: sym.name, startLine: sym.startLine, endLine: Math.min(sym.endLine, sym.startLine + 24) };
      if (meta && sym.name) {
        const idx = meta.lines.findIndex(l => new RegExp(`\\b(?:type|interface|enum|class|function|const|struct|trait|fn|def)\\s+${escapeRegExp(sym.name)}\\b`).test(l));
        if (idx >= 0) return { name: sym.name, ...findBalancedTypeLines(meta.lines, idx, 22) };
      }
      return undefined;
    }).filter((s): s is { name: string; startLine: number; endLine: number } => Boolean(s));

    if (resolvedSyms.length > 1) {
      const minStart = Math.min(...resolvedSyms.map(s => s.startLine));
      const maxEnd = Math.max(...resolvedSyms.map(s => s.endLine));
      if (maxEnd - minStart + 1 <= 48) {
        const item = await tryReadNeighbor({ kind: "types", canonicalPath: cand.canonicalPath, display: cand.display, startLine: minStart, endLine: maxEnd, symbol: resolvedSyms.map(s => s.name).join(", "), heading: `Connected import (${cand.display}::${resolvedSyms.map(s => s.name).join(",")})` });
        if (item) imports.push(item);
      } else {
        for (const sym of resolvedSyms.slice(0, 3)) {
          const item = await tryReadNeighbor({ kind: "types", canonicalPath: cand.canonicalPath, display: cand.display, startLine: sym.startLine, endLine: sym.endLine, symbol: sym.name, heading: `Connected import (${cand.display}::${sym.name})` });
          if (item) imports.push(item);
        }
      }
      continue;
    }
    const targetSym = resolvedSyms[0];
    const fallbackSym = cand.symbols[0];
    const startLine = targetSym?.startLine ?? fallbackSym?.startLine ?? 1;
    const endLine = targetSym?.endLine ?? Math.min(fallbackSym?.endLine ?? 28, startLine + 27);
    const symName = targetSym?.name ?? fallbackSym?.name;
    const item = await tryReadNeighbor({ kind: "types", canonicalPath: cand.canonicalPath, display: cand.display, startLine, endLine, symbol: symName, heading: `Connected import (${cand.display}${symName ? `::${symName}` : ""})` });
    if (item) imports.push(item);
  }

  // 3. Top direct callers (verified non-import call sites only; NEVER default to center = 1!)
  const callers: SliceNeighborItem[] = [];
  const siblingTestRel = findSiblingTestFile(cwd, primaryCanonical, projectRoot);
  const siblingTestCanon = siblingTestRel ? (() => { try { return canonicalExistingPath(resolvePath(cwd, siblingTestRel)); } catch { return undefined; } })() : undefined;

  if (maxCallers > 0 && !request.signal?.aborted) {
    const needle = symbolHint || basename(primaryCanonical, extname(primaryCanonical));
    const verifiedCallers: Array<{ canon: string; rel: string; line: number; isTest: boolean }> = [];
    const seenCaller = new Set<string>();
    const addCaller = (absPath: string, relDisp: string, line: number, role?: string) => {
      try {
        const canon = canonicalExistingPath(absPath);
        if (canon === primaryCanonical || canon === siblingTestCanon || seenCaller.has(canon)) return;
        seenCaller.add(canon);
        verifiedCallers.push({ canon, rel: relDisp, line, isTest: role === "test" || role === "mock" || isTestPath(relDisp) });
      } catch {}
    };

    if (nativeConnected?.ready === true && nativeConnected.found && nativeConnected.callers?.length) {
      for (const hit of nativeConnected.callers) addCaller(resolve(canonicalRoot, hit.path), displayPath(cwd, resolve(canonicalRoot, hit.path)), hit.line, hit.role);
    }
    if (!verifiedCallers.length && symbolHint) {
      try {
        const gCallers = await graphCallers(`${primaryCanonical}:${symbolHint}`, { cwd, limit: maxCallers * 4, signal: request.signal });
        if (gCallers.ok) for (const hit of gCallers.items) addCaller(resolvePath(cwd, hit.path), hit.path, hit.line);
      } catch {}
    } else if (!verifiedCallers.length) {
      for (const rel of findDirectImportersFast(cwd, primaryCanonical, projectRoot, { deadlineMs: 60, excludeCanonical: siblingTestCanon })) {
        if (request.signal?.aborted) break;
        let canon: string;
        try { canon = canonicalExistingPath(resolvePath(cwd, rel)); } catch { continue; }
        if (canon === primaryCanonical || seenCaller.has(canon)) continue;
        const meta = fileDigestAndMeta(canon);
        if (!meta) continue;
        const maskedLines = blankOutStringsAndComments(meta.normalized, extname(canon).toLowerCase()).split("\n");
        const isImp = (l: string) => /^(?:import|export\s+\{|from\s+\S+\s+import|use\s+)/.test(l.trim());
        const hitIdx = maskedLines.findIndex(l => l.trim().length > 0 && !isImp(l) && (!needle || l.includes(needle)));
        const eff = hitIdx >= 0 ? hitIdx : meta.lines.findIndex(l => l.trim().length > 0 && !/^\s*(?:import|export\s+\{)/.test(l) && Boolean(needle && l.includes(needle)));
        if (eff >= 0) { addCaller(canon, rel, eff + 1); continue; }
        const impM = new RegExp(`import\\s+(?:type\\s+)?\\{([^}]+)\\}\\s+from\\s+['"][^'"]*\\b${escapeRegExp(basename(primaryCanonical, ext))}(?:\\.[a-z0-9]+)?['"]`).exec(meta.normalized);
        const syms = impM ? impM[1]!.split(",").map(s => s.trim().replace(/^type\s+/, "").split(/\s+as\s+/).pop()?.trim()).filter((s): s is string => Boolean(s)) : [];
        const symHit = syms.length ? maskedLines.findIndex(l => !/^\s*(?:import|export\s+\{)/.test(l) && syms.some(sym => new RegExp(`\\b${escapeRegExp(sym)}\\b`).test(l))) : -1;
        if (symHit >= 0) addCaller(canon, rel, symHit + 1);
      }
    }

    const prod = verifiedCallers.filter(c => !c.isTest);
    for (const caller of (prod.length ? prod : verifiedCallers).sort((a, b) => a.rel.localeCompare(b.rel)).slice(0, maxCallers)) {
      if (request.signal?.aborted) break;
      const meta = fileDigestAndMeta(caller.canon);
      if (!meta) continue;
      const item = await tryReadNeighbor({
        kind: "callers", canonicalPath: caller.canon, display: displayPath(cwd, caller.canon),
        startLine: Math.max(1, caller.line - 2), endLine: Math.min(meta.lines.length, caller.line + 8), symbol: needle, heading: `Direct caller (${caller.rel})`,
      });
      if (item) callers.push(item);
    }
  }

  // 4. Focused sibling test (omit when symbolHint is unreferenced in non-import lines)
  let siblingTest: SliceNeighborItem | undefined;
  if (siblingTestCanon && !request.signal?.aborted) {
    const meta = fileDigestAndMeta(siblingTestCanon);
    if (meta) {
      if (symbolHint) {
        const maskedLines = blankOutStringsAndComments(meta.normalized, extname(siblingTestCanon).toLowerCase()).split("\n");
        const hitIdx = maskedLines.findIndex(l => !/^\s*(?:import|export\s+\{|from\s+\S+\s+import|use\s+)/.test(l) && new RegExp(`\\b${escapeRegExp(symbolHint)}\\b`).test(l));
        if (hitIdx >= 0) siblingTest = await tryReadNeighbor({ kind: "tests", canonicalPath: siblingTestCanon, display: displayPath(cwd, siblingTestCanon), startLine: Math.max(1, hitIdx - 1), endLine: Math.min(meta.lines.length, hitIdx + 15), heading: `Sibling test (${siblingTestRel})` });
      } else {
        siblingTest = await tryReadNeighbor({ kind: "tests", canonicalPath: siblingTestCanon, display: displayPath(cwd, siblingTestCanon), startLine: 1, endLine: Math.min(meta.lines.length, 40), heading: `Sibling test (${siblingTestRel})` });
      }
    }
  }

  // 5. Confidence-gated local `Why`-Arcs (human steering + ancestor-verified commit rationales)
  if (!request.signal?.aborted) {
    try {
      const whyRes = queryHumanWhyArcs({
        cwd,
        path: primaryCanonical,
        symbol: symbolHint,
        limit: 2,
      });
      if (whyRes.ok && whyRes.lines.length > 0) {
        sectionBlocks.push(whyRes.lines.join("\n"));
      }
    } catch {}
  }
  if (seenPointers.length) sectionBlocks.push(`Already in context:\n${seenPointers.join("\n")}`);
  return {
    ok: true, path: primaryDisplay, canonicalPath: primaryCanonical, hash: primaryRead.tag,
    primary: { path: primaryDisplay, canonicalPath: primaryCanonical, hash: primaryRead.tag, intervals: primaryRead.intervals, complete: primaryRead.complete, summarized: primaryRead.summarized, full: primaryRead.full, text: primaryRead.text },
    imports, callers, ...(siblingTest ? { siblingTest } : {}),
    seenPointers, seen, __seen: seen, text: sectionBlocks.join("\n\n"),
  };
}

/** Compact (`<=180` token) `[Connected]` footer for `read("file::Symbol")`: 1-hop param/return types + top 3 distinct-file prod call sites. */
export async function buildCompactSymbolConnectedFooter(params: {
  cwd: string; canonicalPath: string; projectRoot: string; symbolHint: string; primaryText: string; maxTokens?: number; timeoutMs?: number; signal?: AbortSignal;
}): Promise<string | undefined> {
  const { cwd, canonicalPath, projectRoot, symbolHint, primaryText } = params;
  const maxTokens = Math.max(80, Math.min(260, params.maxTokens ?? 180));
  const budgetMs = Math.max(40, Math.min(2_000, params.timeoutMs ?? 400));
  const ext = extname(canonicalPath).toLowerCase();
  if (!ext || ext === ".md" || ext === ".mdx") return undefined;

  const startedAt = performance.now();
  const deadlineAt = startedAt + budgetMs;
  const remainingMs = () => Math.max(0, Math.floor(deadlineAt - performance.now()));
  const localAbort = new AbortController();
  const onCallerAbort = () => localAbort.abort(params.signal?.reason);
  if (params.signal?.aborted) return undefined;
  params.signal?.addEventListener("abort", onCallerAbort, { once: true });
  const budgetTimer = setTimeout(() => localAbort.abort(new Error("connected_footer_timeout")), budgetMs);
  budgetTimer.unref?.();
  const signal = localAbort.signal;

  try {
    const { canonicalRoot, isContained } = makeContainmentGuard(projectRoot);
    const shownPrimaryLines = new Set<number>();
    for (const line of primaryText.split("\n")) {
      const m = /^(\d+):/.exec(line);
      if (m) shownPrimaryLines.add(Number(m[1]));
    }

    const typeEntries: Array<{ name: string; label: string; priority: number }> = [];
    const seenTypes = new Set<string>();
    const seenTypeNames = new Set<string>();
    const summarize = (lines: string[], startLine: number, endLine: number): string => {
      const parts: string[] = [];
      for (const raw of lines.slice(startLine - 1, Math.min(lines.length, endLine))) {
        const t = raw.trim().replace(/\/\/.*$/, "").trim().replace(/[;,]+$/, "").trim();
        if (!t || t === "{" || t === "}") continue;
        parts.push(t.replace(/\s+/g, " "));
        if (parts.length >= 4) break;
      }
      if (parts.length === 0) return "";
      const j = parts.length > 1 && /\{\s*$/.test(parts[0]!)
        ? `${parts[0]} ${parts.slice(1).join("; ")}`
        : parts.join("; ");
      return j.length > 130 ? `${j.slice(0, 127)}...` : j;
    };
    const pushType = (name: string, canon: string, startLine: number, endLine: number, summary: string, priority: number) => {
      if (!isContained(canon) || seenTypes.has(`${canon}::${name}`)) return;
      if (canon === canonicalPath && shownPrimaryLines.has(startLine)) return;
      seenTypes.add(`${canon}::${name}`);
      seenTypeNames.add(name);
      const range = endLine > startLine ? `${startLine}..${endLine}` : `${startLine}`;
      typeEntries.push({ name, label: `type: ${name} (${displayPath(cwd, canon)}:${range})${summary ? ` — ${summary}` : ""}`, priority });
    };

    const sigRefs = extractPrimarySliceRefs(primaryText, ext);
    const signatureTypeNames = new Set<string>([
      ...sigRefs.returnTypes,
      ...[...sigRefs.paramTypes.values()].map(p => p.typeName),
    ]);
    const selfMetaForFooter = fileDigestAndMeta(canonicalPath);
    const sameFileDeclsFooter = selfMetaForFooter
      ? findSameFileTypeDeclarations(selfMetaForFooter.lines, ext, new Set<string>())
      : new Map<string, { startLine: number; endLine: number }>();
    // Same-file type declaration precedence: resolve local `interface Props` / `type Props` FIRST
    // so an unrelated imported file's `Props` can never shadow this file's own declaration.
    if (selfMetaForFooter) {
      for (const typeName of signatureTypeNames) {
        const localSpan = sameFileDeclsFooter.get(typeName);
        if (localSpan) {
          pushType(typeName, canonicalPath, localSpan.startLine, localSpan.endLine, summarize(selfMetaForFooter.lines, localSpan.startLine, localSpan.endLine), 12);
        }
      }
    }

    let nativeConnected: (NativeConnectedResponse & { ready: boolean }) | undefined;
    const relTarget = relative(canonicalRoot, canonicalPath).replace(/\\/g, "/");
    const raceBudget = <T>(p: Promise<T>, capMs: number): Promise<T | undefined> => {
      const ms = Math.min(remainingMs(), capMs);
      if (ms <= 5) return Promise.resolve(undefined);
      let t: ReturnType<typeof setTimeout> | undefined;
      return Promise.race([
        p.catch(() => undefined),
        new Promise<undefined>(res => { t = setTimeout(() => res(undefined), ms); t.unref?.(); }),
      ]).finally(() => { if (t !== undefined) clearTimeout(t); });
    };
    if (relTarget && !relTarget.startsWith("..") && !signal.aborted && remainingMs() >= 25) {
      nativeConnected = await raceBudget(
        graphQueryWithPiNav<NativeConnectedResponse>({
          root: canonicalRoot,
          op: "connected",
          target: `${relTarget}:${symbolHint}`,
          limit: 10,
          signal,
          timeoutMs: Math.min(remainingMs(), Math.max(40, Math.floor(budgetMs * 0.65))),
        }),
        Math.max(40, Math.floor(budgetMs * 0.65)),
      );
      if (nativeConnected?.ready === false) scheduleBackgroundGraphWarmup(canonicalRoot);
      else if (nativeConnected?.ready === true && nativeConnected.found) {
        for (const t of nativeConnected.types ?? []) {
          try {
            const canon = canonicalExistingPath(resolve(canonicalRoot, t.path));
            if (canon !== canonicalPath && sameFileDeclsFooter.has(t.name)) continue;
            const meta = fileDigestAndMeta(canon);
            const isSigType = signatureTypeNames.has(t.name);
            const prio = isSigType ? 11 : (t.edgeKind === "field_access" ? 10 : 8);
            pushType(
              t.name,
              canon,
              t.startLine,
              t.endLine,
              meta ? summarize(meta.lines, t.startLine, Math.min(meta.lines.length, Math.max(t.startLine, t.endLine))) : (t.signature ?? ""),
              prio,
            );
          } catch {}
        }
      }
    }

    const missingSigTypes = [...signatureTypeNames].filter(n => !seenTypeNames.has(n));
    if (missingSigTypes.length > 0 && !signal.aborted) {
      // 1. Check same-file type declarations outside the already-shown symbol lines (e.g. `ApplyPatchResult`)
      const selfMeta = fileDigestAndMeta(canonicalPath);
      if (selfMeta) {
        for (const typeName of missingSigTypes) {
          const declRe = new RegExp(`^\\s*(?:export\\s+)?(?:declare\\s+)?(?:interface|type|class|enum|struct|trait)\\s+${escapeRegExp(typeName)}\\b`);
          const idx = selfMeta.lines.findIndex((l, i) => !shownPrimaryLines.has(i + 1) && declRe.test(l));
          if (idx >= 0) {
            const r = findBalancedTypeLines(selfMeta.lines, idx, 16);
            pushType(typeName, canonicalPath, r.startLine, r.endLine, summarize(selfMeta.lines, r.startLine, r.endLine), 11);
          }
        }
      }
    }

    if ((!typeEntries.length || [...signatureTypeNames].some(n => !seenTypeNames.has(n))) && !signal.aborted && remainingMs() >= 15) {
      let footerOutgoingItems: OutgoingImportItem[] = [];
      if ((JS_TS_EXTS.has(ext) || ext === ".rs") && PI_NAV_RESOLVE_EXTS.has(ext) && remainingMs() >= 25) {
        footerOutgoingItems = await resolveOutgoingWorkspaceImports({ cwd, canonicalPath, projectRoot, signal, timeoutMs: Math.min(remainingMs(), 100) });
      }
      for (const d of resolveLocalTypeDefs({
        canonicalPath,
        projectRoot,
        ext,
        paramTypes: sigRefs.paramTypes,
        memberAccesses: sigRefs.memberAccesses,
        idents: sigRefs.idents,
        outgoingItems: footerOutgoingItems,
        includeGoSiblings: ext === ".go",
      })) {
        const prio = signatureTypeNames.has(d.typeName) ? 11 : d.priority;
        pushType(d.typeName, d.canonicalPath, d.startLine, d.endLine, summarize(d.lines, d.startLine, d.endLine), prio);
      }
      const stillMissingSig = [...signatureTypeNames].some(n => !seenTypeNames.has(n));
      if ((!typeEntries.length || stillMissingSig) && footerOutgoingItems.length > 0) {
        for (const item of footerOutgoingItems) {
          const meta = fileDigestAndMeta(item.canonicalPath);
          if (!meta) continue;
          const symSpans: OutgoingImportSymbolSpan[] = item.symbolSpans?.length ? item.symbolSpans : item.symbols.map(name => ({ name }));
          for (const sym of symSpans) {
            const symLocal = sym.localName ?? sym.name;
            if (!sigRefs.idents.has(symLocal) && !signatureTypeNames.has(symLocal)) continue;
            if (item.canonicalPath !== canonicalPath && sameFileDeclsFooter.has(symLocal)) continue;
            const sl = sym.startLine ?? (meta.lines.findIndex(l => new RegExp(`\\b(?:interface|type|class|enum|struct|trait)\\s+${escapeRegExp(sym.name)}\\b`).test(l)) + 1);
            if (sl > 0) {
              const r = findBalancedTypeLines(meta.lines, sl - 1, 20);
              const prio = signatureTypeNames.has(symLocal) ? 11 : 8;
              pushType(sym.name, item.canonicalPath, r.startLine, r.endLine, summarize(meta.lines, r.startLine, r.endLine), prio);
              seenTypeNames.add(symLocal);
            }
          }
        }
      }
    }

    const topTypes = typeEntries.sort((a, b) => b.priority - a.priority || a.label.localeCompare(b.label)).slice(0, 3).map(t => t.label);
    const topCallers: string[] = [];
    let prodCallerCount: number | undefined;
    let testCallerCount: number | undefined;
    if (!signal.aborted && remainingMs() >= 15) {
      const raw: Array<{ canonicalKey: string; path: string; line: number; symbol?: string | null; preview?: string; isTest: boolean; tier: number }> = [];
      if (nativeConnected?.ready === true && nativeConnected.found && nativeConnected.callers?.length) {
        for (const hit of nativeConnected.callers) {
          const abs = resolve(canonicalRoot, hit.path);
          let canonKey = abs;
          try {
            canonKey = canonicalExistingPath(abs);
            if (canonKey === canonicalPath) continue;
          } catch {}
          const disp = displayPath(cwd, abs);
          const isTest = hit.role === "test" || hit.role === "mock" || isTestPath(disp);
          raw.push({ canonicalKey: canonKey, path: disp, line: hit.line, symbol: hit.symbol, preview: hit.preview, isTest, tier: callerPriorityTier(disp, isTest) });
        }
      } else if (remainingMs() >= 30) {
        try {
          const gCallers = await raceBudget(
            graphCallers(`${canonicalPath}:${symbolHint}`, { cwd, limit: 15, signal }),
            remainingMs(),
          );
          if (gCallers?.ok) {
            for (const hit of gCallers.items) {
              const abs = resolvePath(cwd, hit.path);
              let canonKey = abs;
              try {
                canonKey = canonicalExistingPath(abs);
                if (canonKey === canonicalPath) continue;
              } catch {}
              const isTest = isTestPath(hit.path);
              raw.push({ canonicalKey: canonKey, path: hit.path, line: hit.line, symbol: hit.symbol, preview: hit.preview, isTest, tier: callerPriorityTier(hit.path, isTest) });
            }
          }
        } catch {}
      }
      // Sort prod/src ahead of scripts/benchmark/eval ahead of tests, then deduplicate 1 caller per canonical file!
      raw.sort((a, b) => a.tier - b.tier || a.path.localeCompare(b.path) || a.line - b.line);
      const deduped: typeof raw = [];
      const seenCallerFile = new Set<string>();
      for (const hit of raw) {
        if (seenCallerFile.has(hit.canonicalKey)) continue;
        seenCallerFile.add(hit.canonicalKey);
        deduped.push(hit);
      }
      const nonTest = deduped.filter(c => !c.isTest);
      const tests = deduped.filter(c => c.isTest);
      prodCallerCount = nonTest.length;
      testCallerCount = tests.length;
      for (const hit of (nonTest.length ? nonTest : deduped).slice(0, 3)) {
        topCallers.push(`caller: ${hit.path}:${hit.line}${hit.symbol ? ` (${hit.symbol})` : ""}${hit.preview ? ` — ${hit.preview.trim().slice(0, 80)}` : ""}`);
      }
    }

    const boundary = !signal.aborted && remainingMs() >= 20
      ? await buildFactualBoundaryInventory({
          cwd,
          canonicalPath,
          projectRoot: canonicalRoot,
          symbolHint,
          sourceText: primaryText,
          callerCount: prodCallerCount,
          testCallerCount,
          includeGitPins: true,
          signal,
        }).catch(() => undefined)
      : undefined;
    const whyLines = !signal.aborted && remainingMs() >= 10
      ? (() => {
          try {
            const whyRes = queryHumanWhyArcs({
              cwd,
              path: canonicalPath,
              symbol: symbolHint,
              limit: 2,
              skipSessionIngest: true,
            });
            return whyRes.ok ? whyRes.lines : [];
          } catch {
            return [];
          }
        })()
      : [];

    const kept: string[] = [];
    for (const row of [...topTypes, ...topCallers]) {
      if (referenceTokenCount(`[Connected]\n${[...kept, row].join("\n")}`) <= maxTokens) kept.push(row);
    }
    // Surface compact `<10ms` external `node_modules` `.d.ts` API signatures for imported library symbols used in this slice.
    if (selfMetaForFooter && JS_TS_EXTS.has(ext) && !signal.aborted && remainingMs() >= 15) {
      const usedSet = new Set<string>([...sigRefs.idents, ...signatureTypeNames]);
      const extCards = await resolveExternalPackageApiCards({
        canonicalRoot,
        canonicalPath,
        sourceText: selfMetaForFooter.normalized,
        ext,
        usedIdents: usedSet,
        maxLinesPerPkg: 14,
        timeoutMs: Math.min(remainingMs(), 100),
        signal,
      });
      let addedExt = 0;
      for (const card of extCards) {
        for (const sym of card.resolvedSymbols) {
          if (addedExt >= 2) break;
          const row = compactExternalApiOneLiner(card.package, sym);
          if (referenceTokenCount(`[Connected]\n${[...kept, row].join("\n")}`) <= maxTokens) {
            kept.push(row);
            addedExt++;
          }
        }
        if (addedExt >= 2) break;
      }
    }
    if ((prodCallerCount ?? 0) >= 3 && symbolHint) {
      const canonCwd = (() => { try { return canonicalExistingPath(cwd); } catch { return resolve(cwd); } })();
      const flowHint = `-> Flow: refs("${displayPath(canonCwd, canonicalPath)}::${symbolHint}")`;
      if (referenceTokenCount(`[Connected]\n${[...kept, flowHint].join("\n")}`) <= maxTokens) {
        kept.push(flowHint);
      }
    }
    const blocks: string[] = [];
    if (kept.length) blocks.push(`[Connected]\n${kept.join("\n")}`);
    if (boundary?.lines.length) blocks.push(boundary.lines.join("\n"));
    if (whyLines.length) blocks.push(whyLines.join("\n"));
    return blocks.length ? blocks.join("\n") : undefined;
  } finally {
    clearTimeout(budgetTimer);
    params.signal?.removeEventListener("abort", onCallerAbort);
  }
}

// ---------------------------------------------------------------------------
// Piece 1B: 1-Call Causal Neighborhood (`refs({ target, view: "neighborhood" })`)
// Single Structural Owner unifying owner body/outline + Factual Boundary Inventory
// + barrel-unwrapped 1-hop types + barrel-unwrapped top 5 prod caller ±3L windows
// + shared-state writers/readers + same-package governing ADR clauses,
// with full SnapshotStore + `seen` Turn-2 edit authority.
// ---------------------------------------------------------------------------

export interface CausalNeighborhoodRequest {
  cwd: string;
  target: string;
  limit?: number;
  budgetTokens?: number;
  sessionId?: string;
  branchEntries?: readonly any[];
  signal?: AbortSignal;
  callNative?: PiNavCaller;
  frontmatterExposureState?: MarkdownFrontmatterExposureState;
  inCodemode?: boolean;
  ledger?: SessionSeenLedger;
  callersPromise?: Promise<GraphCallersResult>;
}

export interface CausalNeighborhoodCallerItem extends SliceNeighborItem {
  line?: number;
  enclosingSymbol?: string;
  via?: string;
}

export interface CausalNeighborhoodResult {
  ok: boolean;
  target: string;
  path?: string;
  canonicalPath?: string;
  symbol?: string;
  hash?: string;
  owner?: {
    path: string;
    canonicalPath: string;
    hash?: string;
    intervals?: Interval[];
    outlined?: boolean;
    lineCount?: number;
    text: string;
  };
  boundaryLines: string[];
  sameFileRefs?: SliceNeighborItem[];
  types: SliceNeighborItem[];
  externalApis?: ExternalPackageApiCard[];
  callers: CausalNeighborhoodCallerItem[];
  totalCallers?: number;
  state?: { target: string; writers: number; readers: number; text: string };
  seen: SeenAuthorityRecord[];
  text: string;
  complete: boolean;
  error?: string;
}

const BARREL_RESOLVE_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

function resolveRelativeModuleFile(fromCanonical: string, specifier: string): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const baseDir = dirname(fromCanonical);
  const raw = resolve(baseDir, specifier);
  const candidates: string[] = [];
  const strippedJs = raw.replace(/\.(?:m|c)?jsx?$/i, "");
  if (strippedJs !== raw) {
    for (const ext of [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]) {
      candidates.push(`${strippedJs}${ext}`);
    }
  }
  candidates.push(raw);
  for (const ext of BARREL_RESOLVE_EXTS) candidates.push(`${raw}${ext}`);
  for (const ext of BARREL_RESOLVE_EXTS) candidates.push(join(raw, `index${ext}`));
  for (const cand of candidates) {
    try {
      if (existsSync(cand) && statSync(cand).isFile()) {
        return canonicalExistingPath(cand);
      }
    } catch {}
  }
  return undefined;
}

function parseBarrelReexports(fromCanonical: string, normalizedText: string): Array<{
  targetCanonical: string;
  wildcard: boolean;
  named: Map<string, string>; // exportedName -> originalName
}> {
  const out: Array<{ targetCanonical: string; wildcard: boolean; named: Map<string, string> }> = [];
  const masked = blankOutStringsAndComments(normalizedText, extname(fromCanonical).toLowerCase());
  // Match against normalizedText (preserving specifiers) while skipping comment-only lines via masked check
  const namedRe = /^\s*export\s+(?:type\s+)?\{([^}]+)\}\s+from\s+['"]([^'"]+)['"]/gm;
  let m: RegExpExecArray | null;
  while ((m = namedRe.exec(normalizedText)) !== null) {
    const targetCanonical = resolveRelativeModuleFile(fromCanonical, m[2]!);
    if (!targetCanonical) continue;
    const named = new Map<string, string>();
    for (const part of m[1]!.split(",")) {
      const cleaned = part.trim().replace(/^type\s+/, "").trim();
      if (!cleaned) continue;
      const aliasM = /^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(cleaned);
      if (aliasM) named.set(aliasM[2]!, aliasM[1]!);
      else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(cleaned)) named.set(cleaned, cleaned);
    }
    if (named.size > 0) out.push({ targetCanonical, wildcard: false, named });
  }
  const starRe = /^\s*export\s+\*\s+(?:as\s+[A-Za-z_$][A-Za-z0-9_$]*\s+)?from\s+['"]([^'"]+)['"]/gm;
  while ((m = starRe.exec(normalizedText)) !== null) {
    const targetCanonical = resolveRelativeModuleFile(fromCanonical, m[1]!);
    if (targetCanonical) out.push({ targetCanonical, wildcard: true, named: new Map() });
  }
  void masked;
  return out;
}

function unwrapBarrelTypeDefinition(
  startCanonical: string,
  symName: string,
  isContained: (p: string) => boolean,
  depth = 0,
  visited = new Set<string>(),
): { canonicalPath: string; symName: string; startLine: number; endLine: number } | undefined {
  if (depth > 3 || visited.has(startCanonical) || !isContained(startCanonical)) return undefined;
  visited.add(startCanonical);
  const meta = fileDigestAndMeta(startCanonical);
  if (!meta) return undefined;
  const declRe = new RegExp(
    `^\\s*(?:export\\s+(?:default\\s+)?)?(?:declare\\s+)?(?:abstract\\s+)?(?:interface|type|enum|class|function|const|struct|trait|fn|def)\\s+${escapeRegExp(symName)}\\b`,
  );
  const idx = meta.lines.findIndex(line => declRe.test(line));
  if (idx >= 0) {
    const span = findBalancedTypeLines(meta.lines, idx, 24);
    return { canonicalPath: startCanonical, symName, startLine: span.startLine, endLine: span.endLine };
  }
  for (const reexp of parseBarrelReexports(startCanonical, meta.normalized)) {
    if (!isContained(reexp.targetCanonical)) continue;
    if (reexp.named.has(symName)) {
      const origName = reexp.named.get(symName)!;
      const found = unwrapBarrelTypeDefinition(reexp.targetCanonical, origName, isContained, depth + 1, visited);
      if (found) return found;
    } else if (reexp.wildcard) {
      const found = unwrapBarrelTypeDefinition(reexp.targetCanonical, symName, isContained, depth + 1, visited);
      if (found) return found;
    }
  }
  return undefined;
}

function isPureBarrelReexporterFor(
  importerCanonical: string,
  importerNormalized: string,
  targetCanonical: string,
  symbolName?: string,
): { reexportsTarget: boolean; exportedAs: string[]; isPureBarrel: boolean } {
  const reexports = parseBarrelReexports(importerCanonical, importerNormalized);
  const exportedAs: string[] = [];
  let reexportsTarget = false;
  for (const r of reexports) {
    if (r.targetCanonical !== targetCanonical) continue;
    if (r.wildcard) {
      reexportsTarget = true;
      if (symbolName) exportedAs.push(symbolName);
    } else if (!symbolName) {
      reexportsTarget = true;
      exportedAs.push(...r.named.keys());
    } else {
      for (const [expName, origName] of r.named.entries()) {
        if (origName === symbolName || expName === symbolName) {
          reexportsTarget = true;
          exportedAs.push(expName);
        }
      }
    }
  }
  const nonEmptyNonReexport = importerNormalized
    .split("\n")
    .map(l => l.trim())
    .filter(l => l.length > 0 && !l.startsWith("//") && !l.startsWith("/*") && !l.startsWith("*") && !/^export\s+(?:type\s+)?(?:\*|\{[^}]*\})\s+from\s+['"]/.test(l));
  return { reexportsTarget, exportedAs: [...new Set(exportedAs)], isPureBarrel: reexportsTarget && nonEmptyNonReexport.length === 0 };
}

function findImportedLocalNames(importerCanonical: string, importerNormalized: string, sourceCanonical: string, expectedSymbols: string[]): string[] {
  const names = new Set<string>(expectedSymbols);
  const impRe = /^\s*import\s+(?:type\s+)?\{([^}]+)\}\s+from\s+['"]([^'"]+)['"]/gm;
  let m: RegExpExecArray | null;
  while ((m = impRe.exec(importerNormalized)) !== null) {
    const resolved = resolveRelativeModuleFile(importerCanonical, m[2]!);
    if (resolved !== sourceCanonical) continue;
    for (const part of m[1]!.split(",")) {
      const cleaned = part.trim().replace(/^type\s+/, "").trim();
      if (!cleaned) continue;
      const aliasM = /^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(cleaned);
      if (aliasM) {
        if (expectedSymbols.length === 0 || expectedSymbols.includes(aliasM[1]!)) names.add(aliasM[2]!);
      } else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(cleaned)) {
        if (expectedSymbols.length === 0 || expectedSymbols.includes(cleaned)) names.add(cleaned);
      }
    }
  }
  return [...names];
}

async function resolveEnclosingSymbolAtLine(
  canonicalPath: string,
  normalized: string,
  lines: readonly string[],
  lineNo: number,
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    const resolved = await resolveStructuralBlocks({ path: canonicalPath, text: normalized, timeoutMs: 300, signal });
    if (resolved?.blocks?.length) {
      const infos = extractBlockSymbolInfo(resolved.blocks, lines)
        .filter(info => info.block.start <= lineNo && info.block.end >= lineNo)
        .sort((a, b) => (a.block.end - a.block.start) - (b.block.end - b.block.start));
      if (infos.length > 0) return infos[0]!.qualifiedName;
    }
  } catch {}
  for (let i = Math.min(lineNo - 1, lines.length - 1); i >= Math.max(0, lineNo - 40); i--) {
    const m = /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\*?|class|const|let|var|def|fn|func(?:\s*\([^)]+\))?)\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(lines[i] ?? "");
    if (m?.[1]) return m[1];
  }
  return undefined;
}

function parseNeighborhoodTarget(rawTarget: string): { filePart: string; symbolHint?: string } {
  const parsed = parseTargetSpec(rawTarget);
  return {
    filePart: parsed.filePart,
    ...(parsed.symbol ? { symbolHint: parsed.symbol } : {}),
  };
}

function recordSeenAuthority(
  canonicalPath: string,
  display: string,
  normalized: string,
  intervals: Interval[],
  blocks: SnapshotBlock[] | undefined,
  ledger: SessionSeenLedger,
  seenList: SeenAuthorityRecord[],
  fullDelivered = false,
): { tag: string; digest: string } {
  const lineNums: number[] = [];
  for (const iv of intervals) {
    for (let ln = iv.start; ln <= iv.end; ln++) lineNums.push(ln);
  }
  const snap = snapshots.record(canonicalPath, normalized, lineNums, blocks);
  ledger.record({
    canonicalPath,
    displayPath: display,
    digest: snap.digest,
    tag: snap.tag,
    intervals,
    fullDelivered,
  });
  const existing = seenList.find(s => s.canonicalPath === canonicalPath && s.digest === snap.digest);
  if (existing) {
    existing.intervals = [...existing.intervals, ...intervals];
    if (blocks?.length) existing.blocks = [...(existing.blocks ?? []), ...blocks];
  } else {
    seenList.push({
      path: display,
      canonicalPath,
      tag: snap.tag,
      digest: snap.digest,
      intervals: [...intervals],
      ...(blocks?.length ? { blocks: [...blocks] } : {}),
    });
  }
  return { tag: snap.tag, digest: snap.digest };
}

function detectStateTargetForOwner(ownerText: string, symbolHint?: string): string | undefined {
  const fileLit = /['"`]([^'"`\s/\\]*\.(?:db|sqlite3?|lock|json|yaml|yml))['"`]/i.exec(ownerText);
  if (fileLit?.[1]) return fileLit[1];
  const storageKey = /(?:localStorage|sessionStorage)\.(?:getItem|setItem|removeItem)\s*\(\s*['"`]([^'"`]{3,60})['"`]/.exec(ownerText);
  if (storageKey?.[1]) return storageKey[1];
  if (symbolHint && symbolHint.length >= 5 && /(?:store|cache|state|ledger|db|lock|queue|registry|pool|index|session)/i.test(symbolHint)) {
    return symbolHint;
  }
  return undefined;
}

function findImportersOfBarrelFast(projectRoot: string, barrelCanonical: string, maxFiles = 600): string[] {
  const out: string[] = [];
  const skip = new Set([".git", "node_modules", "dist", "build", "target", ".next", ".nuxt", ".venv", "venv", ".pi", ".cache", "vendor", "coverage"]);
  let scanned = 0;
  const walk = (dir: string, depth: number) => {
    if (depth > 8 || scanned >= maxFiles) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (scanned >= maxFiles) return;
      if (ent.isDirectory()) {
        if (skip.has(ent.name)) continue;
        walk(join(dir, ent.name), depth + 1);
      } else if (ent.isFile() && JS_TS_EXTS.has(extname(ent.name).toLowerCase())) {
        scanned++;
        const abs = join(dir, ent.name);
        let canon: string;
        try { canon = canonicalExistingPath(abs); } catch { continue; }
        if (canon === barrelCanonical) continue;
        let src = "";
        try { src = readFileSync(canon, "utf8").slice(0, 16_384); } catch { continue; }
        const fromRe = /\bfrom\s+['"](\.[^'"]+)['"]/g;
        let m: RegExpExecArray | null;
        while ((m = fromRe.exec(src)) !== null) {
          if (resolveRelativeModuleFile(canon, m[1]!) === barrelCanonical) {
            out.push(canon);
            break;
          }
        }
      }
    }
  };
  walk(projectRoot, 0);
  return out;
}

interface SameFileReferencedDecl {
  name: string;
  startLine: number;
  endLine: number;
  priority: number;
}

const THIN_WRAPPER_SAME_FILE_RE_BY_LANG = {
  js: /^(?:export\s+(?:default\s+)?)?(?:const|let|var|(?:async\s+)?function\*?|class|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/,
  py: /^(?:(?:async\s+)?def|class)\s+([A-Za-z_][A-Za-z0-9_]*)\b|^([A-Z][A-Z0-9_]{1,})\s*(?::[^=]+)?=/,
  go: /^(?:func|var|const)\s+([A-Za-z_][A-Za-z0-9_]*)\b/,
  rs: /^(?:pub(?:\([^)]*\))?\s+)?(?:const|static|(?:async\s+)?fn)\s+([A-Za-z_][A-Za-z0-9_]*)\b/,
};

function computeBalancedDeclEndLine(lines: readonly string[], startIdx: number, ext: string, maxScan = 160): number {
  const sliceEnd = Math.min(lines.length, startIdx + maxScan);
  const sliceText = lines.slice(startIdx, sliceEnd).join("\n");
  const masked = blankOutStringsAndComments(sliceText, ext).split("\n");
  let depth = 0;
  let sawOpen = false;
  for (let offset = 0; offset < masked.length; offset++) {
    const line = masked[offset] ?? "";
    for (let j = 0; j < line.length; j++) {
      const ch = line[j];
      if (ch === "{" || ch === "(" || ch === "[") {
        depth++;
        sawOpen = true;
      } else if (ch === "}" || ch === ")" || ch === "]") {
        depth = Math.max(0, depth - 1);
      }
    }
    if (sawOpen && depth === 0) return startIdx + offset + 1;
    if (!sawOpen && offset === 0 && /;\s*$/.test(line)) return startIdx + 1;
    if (!sawOpen && offset > 0 && line.trim().length > 0 && !/^\s/.test(lines[startIdx + offset] ?? "")) {
      return startIdx + offset;
    }
  }
  return Math.min(lines.length, startIdx + 35);
}

function findSameFileReferencedDecls(params: {
  lines: readonly string[];
  ext: string;
  ownerText: string;
  ownerIntervals: readonly Interval[];
  ownerSymbol: string;
  referencedIdents: ReadonlySet<string>;
  excludedNames: ReadonlySet<string>;
}): SameFileReferencedDecl[] {
  const { lines, ext, ownerText, ownerIntervals, ownerSymbol, referencedIdents, excludedNames } = params;
  const declRe = JS_TS_EXTS.has(ext)
    ? THIN_WRAPPER_SAME_FILE_RE_BY_LANG.js
    : (ext === ".py" || ext === ".pyi")
      ? THIN_WRAPPER_SAME_FILE_RE_BY_LANG.py
      : ext === ".go"
        ? THIN_WRAPPER_SAME_FILE_RE_BY_LANG.go
        : ext === ".rs"
          ? THIN_WRAPPER_SAME_FILE_RE_BY_LANG.rs
          : undefined;
  if (!declRe) return [];
  const ownerStart = ownerIntervals[0]?.start ?? 1;
  const seen = new Set<string>();
  const found: SameFileReferencedDecl[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (!line || /^\s/.test(line)) continue;
    const m = declRe.exec(line);
    const name = m?.[1] || m?.[2];
    if (!name || name === ownerSymbol || seen.has(name)) continue;
    if (!referencedIdents.has(name) || excludedNames.has(name)) continue;
    const lineNum = i + 1;
    if (ownerIntervals.some(iv => lineNum >= iv.start && lineNum <= iv.end)) continue;
    seen.add(name);
    const endLine = computeBalancedDeclEndLine(lines, i, ext);
    let priority = 5;
    if (/^[A-Z][A-Z0-9_]+$/.test(name)) priority += 4;
    if (new RegExp(`(?:=\\{\\s*|\\(\\s*|,\\s*)${escapeRegExp(name)}\\b`).test(ownerText)) priority += 3;
    if (lineNum < ownerStart && ownerStart - endLine <= 40) priority += 2;
    found.push({ name, startLine: lineNum, endLine, priority });
  }
  return found.sort((a, b) => b.priority - a.priority || Math.abs(ownerStart - a.startLine) - Math.abs(ownerStart - b.startLine));
}

export async function buildCausalNeighborhood(request: CausalNeighborhoodRequest): Promise<CausalNeighborhoodResult> {
  const cwd = (() => { try { return canonicalExistingPath(request.cwd); } catch { return request.cwd; } })();
  const rawTarget = (request.target ?? "").trim();
  if (!rawTarget) {
    return {
      ok: false, target: "", boundaryLines: [], types: [], callers: [], seen: [],
      text: "refs(view:'neighborhood') requires a non-empty target (file path or 'path:Symbol').",
      complete: false, error: "target is required",
    };
  }

  const { filePart, symbolHint } = parseNeighborhoodTarget(rawTarget);
  const effectiveSpec = symbolHint ? `${filePart}::${symbolHint}` : filePart;
  const frontmatterExposureState = request.frontmatterExposureState ?? createMarkdownFrontmatterExposureState();
  const ledger = request.ledger ?? getSessionSeenLedger(request.sessionId);
  if (request.branchEntries) ledger.syncBranchCompressMarker(request.branchEntries);

  const maxCallers = Math.max(1, Math.min(8, request.limit ?? 5));
  const maxTypes = 4;
  const budgetTokens = Math.max(1_400, request.budgetTokens ?? 1_800);

  let ownerRead: ReadExactResult;
  try {
    ownerRead = await renderRead({
      cwd,
      path: effectiveSpec,
      signal: request.signal,
      frontmatterExposureState,
      frontmatterMaxBytes: MARKDOWN_FRONTMATTER_BUDGET,
      inCodemode: request.inCodemode,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return {
      ok: false, target: rawTarget, boundaryLines: [], types: [], callers: [], seen: [],
      text: `[refs: ${rawTarget} | view: neighborhood]\nUnavailable: ${msg}`,
      complete: false, error: msg,
    };
  }

  const ownerCanonical = ownerRead.canonicalPath;
  const ownerDisplay = ownerRead.displayPath ?? filePart;
  const seen: SeenAuthorityRecord[] = [];
  if (!ownerCanonical || ownerRead.isDirectory || ownerRead.image) {
    return {
      ok: true, target: rawTarget, path: ownerDisplay, canonicalPath: ownerCanonical, symbol: symbolHint, hash: ownerRead.tag,
      boundaryLines: [], types: [], callers: [], seen: [], text: ownerRead.text, complete: true,
    };
  }

  const projectRoot = detectProjectRoot(ownerCanonical).root;
  const { canonicalRoot, isContained } = makeContainmentGuard(projectRoot);
  const ownerMeta = fileDigestAndMeta(ownerCanonical);
  const ownerIntervals = ownerRead.intervals?.length ? ownerRead.intervals : [{ start: 1, end: Math.min(ownerMeta?.lines.length ?? 1, 80) }];
  const deliveredSpanLines = ownerIntervals.reduce((acc, iv) => acc + Math.max(0, iv.end - iv.start + 1), 0);

  // 1. Owner signature + <=150L separate owner body budget OR AST sub-block :start..end outline on >150L components
  let ownerText = ownerRead.text;
  let ownerOutlined = false;
  let ownerDeliveredIntervals = ownerIntervals;
  if (deliveredSpanLines > 150 && ownerMeta) {
    ownerOutlined = true;
    const spanStart = ownerIntervals[0]!.start;
    const spanEnd = ownerIntervals[ownerIntervals.length - 1]!.end;
    const sigEnd = Math.min(spanEnd, spanStart + 15);
    const headerLines = formatNumberedLines(ownerMeta.lines.slice(spanStart - 1, sigEnd), spanStart);
    const structural = await resolveStructuralBlocks({ path: ownerCanonical, text: ownerMeta.normalized, timeoutMs: 800, signal: request.signal }).catch(() => undefined);
    const infos = extractBlockSymbolInfo(structural?.blocks ?? [], ownerMeta.lines)
      .filter(info => info.block.start >= spanStart && info.block.end <= spanEnd);
    const subOutline = infos.slice(0, 14).map(info => `  ${info.qualifiedName}  :${info.block.start}..${info.block.end}`);
    const outlineBlock = subOutline.length > 0
      ? `\n[Sub-blocks (${deliveredSpanLines}L > 150L; read exact ranges for full body)]\n${subOutline.join("\n")}`
      : `\n[Truncated (${deliveredSpanLines}L > 150L); continue with read("${ownerDisplay}:${sigEnd + 1}..${spanEnd}")]`;
    ownerDeliveredIntervals = [{ start: spanStart, end: sigEnd }];
    ownerText = `${formatHeader(ownerDisplay, ownerMeta.tag)}\n${headerLines}${outlineBlock}`;
    recordSeenAuthority(ownerCanonical, ownerDisplay, ownerMeta.normalized, ownerDeliveredIntervals, structural?.blocks, ledger, seen, false);
  } else if (ownerMeta) {
    const isFull = ownerDeliveredIntervals.length === 1 && ownerDeliveredIntervals[0]!.start === 1 && ownerDeliveredIntervals[0]!.end >= ownerMeta.lines.length;
    recordSeenAuthority(ownerCanonical, ownerDisplay, ownerMeta.normalized, ownerDeliveredIntervals, ownerRead.blocks, ledger, seen, isFull);
  }

  const ext = extname(ownerCanonical).toLowerCase();
  const primaryRefs = extractPrimarySliceRefs(ownerRead.text, ext);
  const relTarget = relative(canonicalRoot, ownerCanonical).replace(/\\/g, "/");

  const goRecHint = symbolHint ? /^\(\*?([A-Za-z_][A-Za-z0-9_]*)\)\.([A-Za-z_][A-Za-z0-9_]*)$/.exec(symbolHint) : null;
  const nativeSymbolHint = goRecHint ? goRecHint[2]! : symbolHint;
  // Warm graph query + boundary inventory + outgoing workspace imports in parallel
  const [nativeConnected, outgoingItems, boundaryInv, externalApis] = await Promise.all([
    relTarget && !relTarget.startsWith("..") && !request.signal?.aborted
      ? graphQueryWithPiNav<NativeConnectedResponse>({
          root: canonicalRoot,
          op: "connected",
          target: nativeSymbolHint ? `${relTarget}:${nativeSymbolHint}` : relTarget,
          limit: 20,
          signal: request.signal,
          timeoutMs: 450,
          callNative: request.callNative,
        }).catch(() => undefined)
      : Promise.resolve(undefined),
    resolveOutgoingWorkspaceImports({
      cwd,
      canonicalPath: ownerCanonical,
      projectRoot,
      signal: request.signal,
      timeoutMs: 2_500,
      callNative: request.callNative,
    }).catch(() => [] as OutgoingImportItem[]),
    buildFactualBoundaryInventory({
      cwd,
      canonicalPath: ownerCanonical,
      projectRoot: canonicalRoot,
      symbolHint,
      sourceText: ownerRead.text,
      includeGitPins: true,
      signal: request.signal,
    }).catch(() => undefined),
    ownerMeta && JS_TS_EXTS.has(ext) && !request.signal?.aborted
      ? resolveExternalPackageApiCards({
          canonicalRoot,
          canonicalPath: ownerCanonical,
          sourceText: ownerMeta.normalized,
          ext,
          usedIdents: primaryRefs.idents,
          maxLinesPerPkg: 16,
          timeoutMs: 180,
          signal: request.signal,
          callNative: request.callNative,
        }).catch(() => [] as ExternalPackageApiCard[])
      : Promise.resolve([] as ExternalPackageApiCard[]),
  ]);
  if (nativeConnected?.ready === false) scheduleBackgroundGraphWarmup(canonicalRoot);

  const boundaryLines = boundaryInv?.lines ?? [];
  // Compact outgoing workspace callees (`Flow Out`) derived from workspace imports referenced in owner slice
  const flowOutEntries: string[] = [];
  const seenFlowOut = new Set<string>();
  for (const item of outgoingItems) {
    if (item.canonicalPath === ownerCanonical || !isContained(item.canonicalPath)) continue;
    const disp = displayPath(cwd, item.canonicalPath);
    const syms = (item.symbolSpans?.length ? item.symbolSpans.map(s => s.name) : item.symbols)
      .filter(s => s && s !== "*" && (!symbolHint || primaryRefs.idents.has(s)));
    const pickedSyms = syms.slice(0, 4);
    const entry = pickedSyms.length > 0 ? `${disp}::${pickedSyms.join(",")}` : disp;
    if (!seenFlowOut.has(entry)) {
      seenFlowOut.add(entry);
      flowOutEntries.push(entry);
    }
    if (flowOutEntries.length >= 8) break;
  }
  const sectionBlocks: string[] = [
    `[refs: ${rawTarget} | view: neighborhood]`,
    ownerText,
    ...(flowOutEntries.length > 0 ? [`Flow Out (${flowOutEntries.length}): ${flowOutEntries.join(" · ")}`] : []),
    ...(boundaryLines.length > 0 ? [boundaryLines.join("\n")] : []),
  ];
  // Separate neighbor budget so a <=150L owner body never starves 1-hop types or production callers
  let usedTokens = 0;

  const deliverWindow = async (opts: {
    kind: SliceNeighborItem["kind"];
    canonicalPath: string;
    display: string;
    startLine: number;
    endLine: number;
    symbol?: string;
    heading: string;
    reserveTokens?: number;
  }): Promise<SliceNeighborItem | undefined> => {
    if (!isContained(opts.canonicalPath)) return undefined;
    const meta = fileDigestAndMeta(opts.canonicalPath);
    if (!meta || meta.lines.length === 0) return undefined;
    const clampedStart = Math.max(1, Math.min(meta.lines.length, opts.startLine));
    const clampedEnd = Math.max(clampedStart, Math.min(meta.lines.length, opts.endLine));
    // Hop-2 SessionSeenLedger deduplication: elide already-seen unchanged neighbor ranges to a 1-line pointer
    const seenCheck = ledger.checkNeighbor({
      canonicalPath: opts.canonicalPath,
      digest: meta.digest,
      start: clampedStart,
      end: clampedEnd,
      fresh: false,
      dedupe: "session",
    });
    if (seenCheck.elide && seenCheck.pointer) {
      const elidedBlock = `--- ${opts.heading} ---\n${seenCheck.pointer}`;
      usedTokens += referenceTokenCount(elidedBlock);
      sectionBlocks.push(elidedBlock);
      return {
        kind: opts.kind,
        path: opts.display,
        canonicalPath: opts.canonicalPath,
        hash: meta.tag,
        intervals: [{ start: clampedStart, end: clampedEnd }],
        symbol: opts.symbol,
        text: seenCheck.pointer,
        elided: true,
      };
    }
    const body = formatNumberedLines(meta.lines.slice(clampedStart - 1, clampedEnd), clampedStart);
    const rendered = `${formatHeader(opts.display, meta.tag)}\n${body}`;
    const blockText = `--- ${opts.heading} ---\n${rendered}`;
    const blockTokens = referenceTokenCount(blockText);
    if (usedTokens + blockTokens > budgetTokens - (opts.reserveTokens ?? 0) && sectionBlocks.length > 2) {
      return undefined;
    }
    usedTokens += blockTokens;
    sectionBlocks.push(blockText);
    const intervals: Interval[] = [{ start: clampedStart, end: clampedEnd }];
    const fullDelivered = clampedStart === 1 && clampedEnd >= meta.lines.length;
    const structural = await resolveStructuralBlocks({ path: opts.canonicalPath, text: meta.normalized, timeoutMs: 250, signal: request.signal }).catch(() => undefined);
    const coveredBlocks = (structural?.blocks ?? []).filter(b => b.start >= clampedStart && b.end <= clampedEnd);
    recordSeenAuthority(opts.canonicalPath, opts.display, meta.normalized, intervals, coveredBlocks.length ? coveredBlocks : undefined, ledger, seen, fullDelivered);
    return {
      kind: opts.kind,
      path: opts.display,
      canonicalPath: opts.canonicalPath,
      hash: meta.tag,
      intervals,
      symbol: opts.symbol,
      text: rendered,
      elided: false,
    };
  };

  // 2. Barrel-unwrapped 1-hop parameter/return type definitions
  const types: SliceNeighborItem[] = [];
  const signatureTypeNames = new Set<string>([
    ...primaryRefs.returnTypes,
    ...[...primaryRefs.paramTypes.values()].map(p => p.typeName),
  ]);
  const explicitlyImportedTypeNames = new Set<string>();
  for (const item of outgoingItems) {
    if (item.symbolSpans && item.symbolSpans.length > 0) {
      for (const sp of item.symbolSpans) {
        const localBinding = sp.localName ?? (sp as { alias?: string }).alias ?? sp.name;
        if (localBinding && localBinding !== "*") explicitlyImportedTypeNames.add(localBinding);
      }
    } else {
      for (const s of item.symbols) explicitlyImportedTypeNames.add(s);
    }
  }
  const sameFileTypes = ownerMeta
    ? findSameFileTypeDeclarations(ownerMeta.lines, ext, explicitlyImportedTypeNames)
    : new Map<string, { startLine: number; endLine: number }>();
  // 1b. Thin (<20L) wrapper same-file referenced top-level constants/helpers (e.g. `return <OptionSwitcher config={CONFIG} />`)
  const sameFileRefs: SliceNeighborItem[] = [];
  if (symbolHint && ownerMeta && deliveredSpanLines < 20 && !ownerOutlined) {
    const excluded = new Set<string>([...explicitlyImportedTypeNames, ...sameFileTypes.keys()]);
    const sameFileDecls = findSameFileReferencedDecls({
      lines: ownerMeta.lines,
      ext,
      ownerText: ownerRead.text,
      ownerIntervals: ownerDeliveredIntervals,
      ownerSymbol: symbolHint,
      referencedIdents: primaryRefs.idents,
      excludedNames: excluded,
    });
    for (const decl of sameFileDecls.slice(0, 2)) {
      const previewEnd = Math.min(decl.endLine, decl.startLine + 34);
      const rangeNote = previewEnd < decl.endLine
        ? `L${decl.startLine}..${decl.endLine}, showing L${decl.startLine}..${previewEnd}`
        : `L${decl.startLine}..${decl.endLine}`;
      const item = await deliverWindow({
        kind: "types",
        canonicalPath: ownerCanonical,
        display: ownerDisplay,
        startLine: decl.startLine,
        endLine: previewEnd,
        symbol: decl.name,
        heading: `Same-file referenced symbol (${decl.name} · ${rangeNote})`,
        reserveTokens: 500,
      });
      if (item) sameFileRefs.push(item);
    }
  }
  const typeCandidates: Array<{ canonicalPath: string; display: string; symName: string; startLine: number; endLine: number; priority: number }> = [];
  const seenTypeKeys = new Set<string>();
  const pushTypeCand = (cand: { canonicalPath: string; symName: string; startLine: number; endLine: number; priority: number }) => {
    if (!isContained(cand.canonicalPath)) return;
    if (cand.canonicalPath !== ownerCanonical && sameFileTypes.has(cand.symName)) return;
    if (cand.canonicalPath === ownerCanonical && ownerDeliveredIntervals.some(iv => cand.startLine >= iv.start && cand.endLine <= iv.end)) return;
    const key = `${cand.canonicalPath}::${cand.symName}`;
    if (seenTypeKeys.has(key)) return;
    seenTypeKeys.add(key);
    typeCandidates.push({ ...cand, display: displayPath(cwd, cand.canonicalPath) });
  };

  // Same-file signature type declarations win over external same-named types (e.g. `HostedCart.tsx::Props`).
  for (const sigType of signatureTypeNames) {
    const localSpan = sameFileTypes.get(sigType);
    if (localSpan) {
      pushTypeCand({
        canonicalPath: ownerCanonical,
        symName: sigType,
        startLine: localSpan.startLine,
        endLine: localSpan.endLine,
        priority: 13,
      });
    }
  }

  if (nativeConnected?.ready === true && nativeConnected.found) {
    for (const t of nativeConnected.types ?? []) {
      try {
        const rawCanon = canonicalExistingPath(resolve(canonicalRoot, t.path));
        const unwrapped = unwrapBarrelTypeDefinition(rawCanon, t.name, isContained);
        if (unwrapped) {
          pushTypeCand({
            canonicalPath: unwrapped.canonicalPath,
            symName: unwrapped.symName,
            startLine: unwrapped.startLine,
            endLine: unwrapped.endLine,
            priority: signatureTypeNames.has(t.name) ? 12 : (t.edgeKind === "field_access" ? 10 : 8),
          });
        } else if (rawCanon !== ownerCanonical) {
          pushTypeCand({ canonicalPath: rawCanon, symName: t.name, startLine: t.startLine, endLine: t.endLine, priority: signatureTypeNames.has(t.name) ? 11 : 7 });
        }
      } catch {}
    }
  }

  for (const item of outgoingItems) {
    if (item.canonicalPath === ownerCanonical || !isContained(item.canonicalPath)) continue;
    const spans: OutgoingImportSymbolSpan[] = item.symbolSpans?.length ? item.symbolSpans : item.symbols.map(name => ({ name }));
    for (const s of spans) {
      const localId = s.localName ?? s.name;
      if (symbolHint && !signatureTypeNames.has(localId) && !primaryRefs.idents.has(localId)) continue;
      const unwrapped = unwrapBarrelTypeDefinition(item.canonicalPath, s.name, isContained);
      if (unwrapped) {
        pushTypeCand({
          canonicalPath: unwrapped.canonicalPath,
          symName: unwrapped.symName,
          startLine: unwrapped.startLine,
          endLine: unwrapped.endLine,
          priority: signatureTypeNames.has(localId) ? 12 : 7,
        });
      } else if (s.startLine && s.endLine) {
        pushTypeCand({
          canonicalPath: item.canonicalPath,
          symName: s.name,
          startLine: s.startLine,
          endLine: Math.min(s.endLine, s.startLine + 20),
          priority: signatureTypeNames.has(localId) ? 10 : 5,
        });
      }
    }
  }

  if (primaryRefs.paramTypes.size > 0) {
    for (const d of resolveLocalTypeDefs({
      canonicalPath: ownerCanonical,
      projectRoot,
      ext,
      paramTypes: primaryRefs.paramTypes,
      memberAccesses: primaryRefs.memberAccesses,
      idents: primaryRefs.idents,
      outgoingItems,
      includeGoSiblings: ext === ".go",
    })) {
      const unwrapped = unwrapBarrelTypeDefinition(d.canonicalPath, d.typeName, isContained);
      if (unwrapped) {
        pushTypeCand({ canonicalPath: unwrapped.canonicalPath, symName: unwrapped.symName, startLine: unwrapped.startLine, endLine: unwrapped.endLine, priority: 11 });
      } else {
        pushTypeCand({ canonicalPath: d.canonicalPath, symName: d.typeName, startLine: d.startLine, endLine: d.endLine, priority: d.priority });
      }
    }
  }

  typeCandidates.sort((a, b) => b.priority - a.priority || a.display.localeCompare(b.display));
  for (const cand of typeCandidates.slice(0, maxTypes)) {
    const item = await deliverWindow({
      kind: "types",
      canonicalPath: cand.canonicalPath,
      display: cand.display,
      startLine: cand.startLine,
      endLine: Math.min(cand.endLine, cand.startLine + 18),
      symbol: cand.symName,
      heading: `1-hop type (${cand.display}::${cand.symName})`,
      reserveTokens: 450,
    });
    if (item) types.push(item);
  }
  if (externalApis.length > 0) {
    for (const apiCard of externalApis.slice(0, 2)) {
      const extBlock = `--- External API (${apiCard.package}${apiCard.version ? `@${apiCard.version}` : ""}) ---\n${apiCard.card}`;
      const extTokens = referenceTokenCount(extBlock);
      if (usedTokens + extTokens <= budgetTokens - 350) {
        usedTokens += extTokens;
        sectionBlocks.push(extBlock);
      }
    }
  }

  // 3. Top 5 production call-site windows (±3 numbered lines + enclosing symbol + [callerPath#HASH], unwrapping barrels!)
  const callers: CausalNeighborhoodCallerItem[] = [];
  const siblingTestRel = findSiblingTestFile(cwd, ownerCanonical, projectRoot);
  const siblingTestCanon = siblingTestRel ? (() => { try { return canonicalExistingPath(resolvePath(cwd, siblingTestRel)); } catch { return undefined; } })() : undefined;

  interface CallerHit { canon: string; rel: string; line: number; isTest: boolean; tier: number; via?: string; enclosingSymbol?: string }
  const rawCallers: CallerHit[] = [];
  const seenCallerFiles = new Set<string>();
  const addCallerHit = (canon: string, rel: string, line: number, role?: string, via?: string, enclosingSymbol?: string) => {
    if (canon === ownerCanonical || !isContained(canon)) return;
    const key = `${canon}:${line}`;
    if (seenCallerFiles.has(key)) return;
    seenCallerFiles.add(key);
    const isTest = role === "test" || role === "mock" || isTestPath(rel) || canon === siblingTestCanon;
    rawCallers.push({ canon, rel, line, isTest, tier: callerPriorityTier(rel, isTest), via, enclosingSymbol });
  };

  if (nativeConnected?.ready === true && nativeConnected.found && nativeConnected.callers?.length) {
    for (const hit of nativeConnected.callers) {
      try {
        const abs = resolve(canonicalRoot, hit.path);
        const canon = canonicalExistingPath(abs);
        const meta = fileDigestAndMeta(canon);
        if (meta && isPureBarrelReexporterFor(canon, meta.normalized, ownerCanonical, symbolHint).isPureBarrel) continue;
        addCallerHit(canon, displayPath(cwd, canon), hit.line, hit.role, undefined, hit.symbol ?? undefined);
      } catch {}
    }
  }

  // Consume shared callersPromise from `refs` when provided (avoids redundant repo-wide scans)
  let sharedCallersExhaustive = false;
  if (request.callersPromise && !request.signal?.aborted) {
    try {
      const sharedCallers = await request.callersPromise;
      if (sharedCallers?.ok) {
        if (sharedCallers.complete && !sharedCallers.capped && sharedCallers.items.length > 0) {
          sharedCallersExhaustive = true;
        }
        for (const hit of sharedCallers.items) {
          try {
            const canon = canonicalExistingPath(resolvePath(cwd, hit.path));
            const meta = fileDigestAndMeta(canon);
            if (meta && isPureBarrelReexporterFor(canon, meta.normalized, ownerCanonical, symbolHint).isPureBarrel) continue;
            addCallerHit(canon, hit.path, hit.line, undefined, undefined, hit.symbol);
          } catch {}
        }
      }
    } catch {}
  }

  // Direct importers + barrel re-export unwrapping (up to 2 barrel hops, works even cold!)
  if (!sharedCallersExhaustive) {
  const barrelQueue: Array<{ targetCanon: string; symbols: string[]; via?: string; depth: number }> = [
    { targetCanon: ownerCanonical, symbols: symbolHint ? [symbolHint] : [], depth: 0 },
  ];
  const visitedImporters = new Set<string>([ownerCanonical]);
  while (barrelQueue.length > 0 && !request.signal?.aborted) {
    const cur = barrelQueue.shift()!;
    const directRels = findDirectImportersFast(cwd, cur.targetCanon, projectRoot, { deadlineMs: 80 });
    const directCanons: string[] = [];
    for (const rel of directRels) {
      try { directCanons.push(canonicalExistingPath(resolvePath(cwd, rel))); } catch {}
    }
    if (cur.depth > 0 || /^index\.[^.]+$/i.test(basename(cur.targetCanon))) {
      for (const barrelImp of findImportersOfBarrelFast(canonicalRoot, cur.targetCanon)) {
        if (!directCanons.includes(barrelImp)) directCanons.push(barrelImp);
      }
    }
    for (const impCanon of directCanons) {
      if (visitedImporters.has(impCanon) || !isContained(impCanon)) continue;
      visitedImporters.add(impCanon);
      const meta = fileDigestAndMeta(impCanon);
      if (!meta) continue;
      const barrelCheck = isPureBarrelReexporterFor(impCanon, meta.normalized, cur.targetCanon, cur.symbols[0]);
      if (barrelCheck.reexportsTarget && cur.depth < 2) {
        barrelQueue.push({
          targetCanon: impCanon,
          symbols: barrelCheck.exportedAs.length > 0 ? barrelCheck.exportedAs : cur.symbols,
          via: cur.via ?? displayPath(cwd, impCanon),
          depth: cur.depth + 1,
        });
        if (barrelCheck.isPureBarrel) continue;
      }
      const localNames = findImportedLocalNames(impCanon, meta.normalized, cur.targetCanon, cur.symbols);
      const maskedLines = blankOutStringsAndComments(meta.normalized, extname(impCanon).toLowerCase()).split("\n");
      const isImpLine = (l: string) => /^(?:import|export\s+(?:type\s+)?(?:\*|\{[^}]*\})\s+from|from\s+\S+\s+import|use\s+)/.test(l.trim());
      let hitIdx = -1;
      for (const name of localNames) {
        const re = new RegExp(`\\b${escapeRegExp(name)}\\b`);
        hitIdx = maskedLines.findIndex(l => l.trim().length > 0 && !isImpLine(l) && re.test(l));
        if (hitIdx >= 0) break;
      }
      if (hitIdx < 0 && localNames.length === 0) {
        const stem = basename(cur.targetCanon, extname(cur.targetCanon));
        hitIdx = maskedLines.findIndex(l => l.trim().length > 0 && !isImpLine(l) && l.includes(stem));
      }
      if (hitIdx >= 0) {
        addCallerHit(impCanon, displayPath(cwd, impCanon), hitIdx + 1, undefined, cur.via);
      }
    }
  }
  }

  if (!request.callersPromise && rawCallers.length === 0 && symbolHint && !request.signal?.aborted) {
    try {
      const gCallers = await graphCallers(`${ownerCanonical}:${symbolHint}`, { cwd, limit: maxCallers * 3, signal: request.signal });
      if (gCallers.ok) {
        for (const hit of gCallers.items) {
          try {
            const canon = canonicalExistingPath(resolvePath(cwd, hit.path));
            addCallerHit(canon, hit.path, hit.line, undefined, undefined, hit.symbol);
          } catch {}
        }
      }
    } catch {}
  }

  // Deduplicate to 1 best call-site per canonical file, preferring prod over tests
  rawCallers.sort((a, b) => a.tier - b.tier || a.rel.localeCompare(b.rel) || a.line - b.line);
  const perFileCallers: CallerHit[] = [];
  const seenPerFile = new Set<string>();
  for (const hit of rawCallers) {
    if (seenPerFile.has(hit.canon)) continue;
    seenPerFile.add(hit.canon);
    perFileCallers.push(hit);
  }
  const isScriptOrBench = (relPath: string) => /(?:^|\/)(?:scripts?|bench(?:marks?)?|evals?|fixtures?|examples?)(?:\/|$)/i.test(relPath.replace(/\\/g, "/"));
  const prodCallers = perFileCallers.filter(c => !c.isTest && !isScriptOrBench(c.rel));
  const scriptCallers = perFileCallers.filter(c => !c.isTest && isScriptOrBench(c.rel));
  const callerPool = prodCallers.length > 0 ? prodCallers : (scriptCallers.length > 0 ? scriptCallers : perFileCallers);
  const totalCallers = callerPool.length;
  const pickedCallers = callerPool.slice(0, maxCallers);
  const callersHeaderInsertIdx = sectionBlocks.length;

  for (const caller of pickedCallers) {
    if (request.signal?.aborted) break;
    const meta = fileDigestAndMeta(caller.canon);
    if (!meta) continue;
    const enclosing = caller.enclosingSymbol ?? await resolveEnclosingSymbolAtLine(caller.canon, meta.normalized, meta.lines, caller.line, request.signal);
    const viaTag = caller.via ? ` · via ${caller.via}` : "";
    const symTag = enclosing ? ` · in ${enclosing}` : "";
    const item = await deliverWindow({
      kind: "callers",
      canonicalPath: caller.canon,
      display: caller.rel,
      startLine: Math.max(1, caller.line - 3),
      endLine: Math.min(meta.lines.length, caller.line + 3),
      symbol: enclosing ?? symbolHint,
      heading: `Caller (${caller.rel}:${caller.line}${symTag}${viaTag})`,
    });
    if (item) {
      callers.push({
        ...item,
        line: caller.line,
        ...(enclosing ? { enclosingSymbol: enclosing } : {}),
        ...(caller.via ? { via: caller.via } : {}),
      });
    }
    // Surface same-file JSX render callsites (`<LocalName ... />`) when a caller binds the target via `React.lazy(...)` / `lazyWithChunkRetry(...)`
    const lazyWindow = meta.lines
      .slice(Math.max(0, caller.line - 2), Math.min(meta.lines.length, caller.line + 2))
      .join("\n");
    const lazyBindMatch = /\b(?:const|let|var)\s+([A-Z][A-Za-z0-9_$]*)\s*=\s*(?:React\.)?(?:lazy|lazyWithChunkRetry|dynamic|loadable)\s*\(/.exec(lazyWindow);
    if (lazyBindMatch?.[1]) {
      const lazyCompName = lazyBindMatch[1];
      const jsxRe = new RegExp(`<${escapeRegExp(lazyCompName)}(?=[\\s/>])`);
      const jsxLines: number[] = [];
      for (let li = 0; li < meta.lines.length; li++) {
        const ln = li + 1;
        if (Math.abs(ln - caller.line) <= 3) continue;
        if (jsxRe.test(meta.lines[li]!)) {
          jsxLines.push(ln);
          if (jsxLines.length >= 2) break;
        }
      }
      for (const jsxLine of jsxLines) {
        const jsxEnclosing = await resolveEnclosingSymbolAtLine(caller.canon, meta.normalized, meta.lines, jsxLine, request.signal);
        const jsxSymTag = jsxEnclosing ? ` · in ${jsxEnclosing}` : "";
        await deliverWindow({
          kind: "callers",
          canonicalPath: caller.canon,
          display: caller.rel,
          startLine: Math.max(1, jsxLine - 2),
          endLine: Math.min(meta.lines.length, jsxLine + 3),
          symbol: jsxEnclosing ?? lazyCompName,
          heading: `Caller JSX render (${caller.rel}:${jsxLine}${jsxSymTag} · lazy ${lazyCompName})`,
        });
      }
    }
  }
  if (callers.length > 0) {
    const isProdPool = prodCallers.length > 0;
    const kindLabel = isProdPool ? "prod callers" : (scriptCallers.length > 0 ? "script/bench callers" : "callers");
    const headerLine = callers.length < totalCallers
      ? `Callers (showing ${callers.length} of ${totalCallers}): [TRUNCATED · ${callers.length}/${totalCallers} ${kindLabel}]`
      : `Callers (${callers.length}/${totalCallers}): [EXHAUSTIVE · ${callers.length}/${totalCallers} ${kindLabel}]`;
    sectionBlocks.splice(callersHeaderInsertIdx, 0, headerLine);
  }

  // 4a. Non-empty shared-state writers/readers (`state-map.ts`)
  let stateSummary: CausalNeighborhoodResult["state"];
  const stateTarget = detectStateTargetForOwner(ownerRead.text, symbolHint);
  if (stateTarget && !request.signal?.aborted) {
    try {
      const stateRes = await buildStateMap(stateTarget, { cwd: canonicalRoot, limit: 8, signal: request.signal });
      if (stateRes.ok && (stateRes.writers.length > 0 || stateRes.readers.length > 0)) {
        const stateBlock = `--- Shared State (${stateTarget}) ---\n${stateRes.text}`;
        if (usedTokens + referenceTokenCount(stateBlock) <= budgetTokens + 250) {
          usedTokens += referenceTokenCount(stateBlock);
          sectionBlocks.push(stateBlock);
        }
        stateSummary = {
          target: stateTarget,
          writers: stateRes.writers.length,
          readers: stateRes.readers.length,
          text: stateRes.text,
        };
      }
    } catch {}
  }

  return {
    ok: true,
    target: rawTarget,
    path: ownerDisplay,
    canonicalPath: ownerCanonical,
    ...(symbolHint ? { symbol: symbolHint } : {}),
    hash: ownerMeta?.tag ?? ownerRead.tag,
    owner: {
      path: ownerDisplay,
      canonicalPath: ownerCanonical,
      hash: ownerMeta?.tag ?? ownerRead.tag,
      intervals: ownerDeliveredIntervals,
      outlined: ownerOutlined,
      lineCount: ownerMeta?.lines.length ?? ownerRead.lineCount,
      text: ownerText,
    },
    boundaryLines,
    ...(sameFileRefs.length > 0 ? { sameFileRefs } : {}),
    types,
    ...(externalApis.length > 0 ? { externalApis } : {}),
    callers,
    totalCallers,
    ...(stateSummary ? { state: stateSummary } : {}),
    seen,
    text: sectionBlocks.join("\n\n"),
    complete: true,
  };
}

const MONOLITH_CALLEE_SKIP_NAMES = new Set([
  "if", "for", "while", "switch", "catch", "return", "throw", "typeof", "delete", "await",
  "async", "function", "class", "new", "super", "import", "require", "String", "Number",
  "Boolean", "Array", "Object", "Map", "Set", "Promise", "Error", "RegExp", "Date", "Math", "JSON",
]);

// Silent-Until-Anomaly jump line for explicit line-range reads inside large (>=800L) monolith files:
// emits 0 bytes on normal files, full reads, symbol reads, or slices with 0 out-of-range same-file callees.
export async function buildMonolithOutOfRangeCalleesFooter(params: {
  canonicalPath: string;
  intervals: readonly Interval[];
  minMonolithLines?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<string | undefined> {
  const ext = extname(params.canonicalPath).toLowerCase();
  if (!CODE_EDGE_EXTS.has(ext) || !params.intervals.length) return undefined;
  const meta = fileDigestAndMeta(params.canonicalPath);
  const minLines = params.minMonolithLines ?? 800;
  if (!meta || meta.lines.length < minLines || meta.normalized.length > 2 * 1024 * 1024) return undefined;

  let viewedLineCount = 0;
  for (const iv of params.intervals) viewedLineCount += Math.max(0, iv.end - iv.start + 1);
  if (viewedLineCount >= meta.lines.length * 0.85) return undefined;

  const overlapsViewed = (start: number, end: number): boolean =>
    params.intervals.some((iv) => start <= iv.end && end >= iv.start);

  const sliceChunks: string[] = [];
  for (const iv of params.intervals) {
    const lo = Math.max(1, iv.start);
    const hi = Math.min(meta.lines.length, iv.end);
    if (hi >= lo) sliceChunks.push(meta.lines.slice(lo - 1, hi).join("\n"));
  }
  if (!sliceChunks.length) return undefined;
  const maskedSlice = blankOutStringsAndComments(sliceChunks.join("\n"), ext);
  const calledNames = new Set<string>();
  const callRe = /\b([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = callRe.exec(maskedSlice)) !== null) {
    const ident = m[1]!;
    if (!MONOLITH_CALLEE_SKIP_NAMES.has(ident)) calledNames.add(ident);
  }
  if (calledNames.size === 0) return undefined;

  const resolved = await resolveStructuralBlocks({
    path: params.canonicalPath,
    text: meta.normalized,
    timeoutMs: params.timeoutMs ?? 250,
    signal: params.signal,
  }).catch(() => undefined);
  if (!resolved?.blocks?.length) return undefined;

  const containerKinds = new Set(["class", "struct", "interface", "impl", "module", "namespace", "enum", "trait", "type"]);
  const infos = extractBlockSymbolInfo(resolved.blocks, meta.lines);
  const matched: Array<{ label: string; start: number; end: number }> = [];
  const seenName = new Set<string>();
  for (const info of infos) {
    if (containerKinds.has(info.block.kind.toLowerCase())) continue;
    if (overlapsViewed(info.block.start, info.block.end)) continue;
    if (!calledNames.has(info.name) || seenName.has(info.qualifiedName)) continue;
    seenName.add(info.qualifiedName);
    matched.push({ label: info.qualifiedName, start: info.block.start, end: info.block.end });
  }
  if (matched.length === 0) return undefined;
  matched.sort((a, b) => a.start - b.start);
  const shown = matched.slice(0, 6).map((item) => `${item.label} (:${item.start}..${item.end})`);
  const extra = matched.length > 6 ? ` (+${matched.length - 6} more)` : "";
  return `[Same-file callees outside range] ${shown.join(" · ")}${extra}`;
}
