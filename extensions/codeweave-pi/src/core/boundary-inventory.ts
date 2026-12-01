// Neutral Factual Boundary & Side-Effect Inventory (`Wave E1`).
// Extracts strictly factual boundary metadata (consumed React Contexts, runtime globals/effects,
// in-repo sibling test mock pins, and fast git #issue/CVE/revert pins) for `read("file::Sym")`
// and default `refs`. NEVER emits a "safe to delete" or "safe to collapse" certificate (preserving S1).

import { execFile } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { findSiblingTestFile } from "./edges-footer.ts";
import { blankOutStringsAndComments, stripCommentsOnly } from "./source-mask.ts";
const execFileP = promisify(execFile);

export interface ContextDependency {
  context: string;
  fields: string[];
}

export interface SiblingMockPin {
  testFile: string;
  target: string;
  stubs: string[];
}

export interface OpsScaleWarning {
  path: string;
  basename: string;
  bytes: number;
  message: string;
}

export interface FactualBoundaryInventory {
  symbol?: string;
  contexts: ContextDependency[];
  effects: string[];
  siblingMocks: SiblingMockPin[];
  historyPins: string[];
  opsScaleWarnings: OpsScaleWarning[];
  lines: string[];
}

const RUNTIME_EFFECT_PATTERNS: Array<{ label: string; re: RegExp; dynamicLabel?: (m: RegExpExecArray) => string }> = [
  { label: "localStorage", re: /\blocalStorage\b/ },
  { label: "sessionStorage", re: /\bsessionStorage\b/ },
  { label: "process.env", re: /\bprocess\.env(?:\.([A-Za-z_][A-Za-z0-9_]*)|\[['"]([^'"]+)['"]\])?/, dynamicLabel: (m) => (m[1] || m[2]) ? `process.env.${m[1] || m[2]}` : "process.env" },
  { label: "os.environ", re: /\bos\.(?:environ|getenv)\b/ },
  { label: "timer.unref", re: /\.unref\s*\?\.\s*\(|\.unref\s*\(/ },
  { label: "process.kill", re: /\bprocess\.kill\s*\(/ },
  { label: "setTimeout", re: /\bsetTimeout\s*\(/ },
  { label: "setInterval", re: /\bsetInterval\s*\(/ },
  { label: "addEventListener", re: /\baddEventListener\s*\(/ },
  { label: "postMessage", re: /\b(?:postMessage|onMessage)\b/ },
  { label: "subscribe", re: /\bsubscribe\s*\(\s*['"]([^'"]{1,32})['"]/, dynamicLabel: (m) => `subscribe('${m[1]}')` },
  { label: "iframeResizer", re: /\biframeResizer\b/ },
  { label: "document.body", re: /\bdocument\.body\b/ },
  { label: "fetch", re: /\bfetch\s*\(/ },
  { label: "child_process", re: /\b(?:spawn|spawnSync|execFile|execFileSync|execSync)\s*\(/ },
];

const gitHistoryPinCache = new Map<string, { at: number; pins: string[] }>();
const GIT_PIN_CACHE_TTL_MS = 30_000;
const HISTORY_PIN_RE = /(?:#\d{2,7}\b|CVE-\d{4}-\d{4,7}|\brevert(?:ed|ing)?\b)/i;

function stripLineNumberPrefix(text: string): string {
  const lines = text.split("\n");
  let numbered = 0;
  for (const l of lines.slice(0, 12)) {
    if (/^\d+:/.test(l)) numbered++;
  }
  if (numbered >= Math.min(2, lines.length)) {
    return lines
      .filter(l => !/^\[[^\]]+#[0-9A-F]{6,}\]$/.test(l))
      .map(l => (/^\d+:(.*)$/.exec(l)?.[1] ?? l))
      .join("\n");
  }
  return text;
}

export function extractReactContexts(source: string): ContextDependency[] {
  const out = new Map<string, Set<string>>();
  // Match `const { a, b: alias } = useContext(OrderStorageContext)`
  const destructRe = /\b(?:const|let|var)\s*\{([^}]{1,300})\}\s*=\s*(?:React\.)?useContext\s*\(\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\)/g;
  for (const m of source.matchAll(destructRe)) {
    const rawFields = m[1] ?? "";
    const ctxName = m[2]!;
    let set = out.get(ctxName);
    if (!set) { set = new Set<string>(); out.set(ctxName, set); }
    for (const seg of rawFields.split(",")) {
      const cleaned = seg.trim().split("=")[0]?.trim().split(":")[0]?.trim();
      if (cleaned && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(cleaned)) {
        set.add(cleaned);
      }
    }
  }
  // Match bare `useContext(OrderStorageContext)` without destructuring
  const bareRe = /\b(?:React\.)?useContext\s*\(\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\)/g;
  for (const m of source.matchAll(bareRe)) {
    const ctxName = m[1]!;
    if (!out.has(ctxName)) out.set(ctxName, new Set<string>());
  }
  return [...out.entries()].map(([context, fields]) => ({
    context,
    fields: [...fields].sort(),
  }));
}

export function extractRuntimeEffects(source: string, ext: string): string[] {
  const masked = blankOutStringsAndComments(source, ext);
  const found: string[] = [];
  const seen = new Set<string>();
  for (const spec of RUNTIME_EFFECT_PATTERNS) {
    // subscribe('open-cart') needs raw string literal; others run on masked code so comments/strings never false-fire
    const haystack = spec.label === "subscribe" || spec.label === "process.env" ? source : masked;
    const m = spec.re.exec(haystack);
    if (!m) continue;
    // Verify the match isn't inside a line comment when scanning raw source
    if (haystack === source) {
      const lineStart = source.lastIndexOf("\n", m.index) + 1;
      const prefix = source.slice(lineStart, m.index);
      if (/\/\/|#/.test(prefix)) continue;
    }
    const label = spec.dynamicLabel ? spec.dynamicLabel(m) : spec.label;
    if (!seen.has(label)) {
      seen.add(label);
      found.push(label);
    }
  }
  return found;
}

export function extractSiblingTestMockPins(testAbsPath: string, testDisplayPath: string): SiblingMockPin[] {
  try {
    if (!existsSync(testAbsPath)) return [];
    const st = statSync(testAbsPath);
    if (!st.isFile() || st.size > 256 * 1024) return [];
    const content = readFileSync(testAbsPath, "utf8");
    if (!/(?:vi\.fn|jest\.fn|mockReturnValue|mockImplementation)/.test(content)) return [];
    const stubs = new Set<string>();
    // Match object property mocks: `getLocalOrder: vi.fn()` / `foo: jest.fn(...)`
    const propMockRe = /\b([A-Za-z_$][A-Za-z0-9_$]*)\s*:\s*(?:vi|jest)\.fn\s*\(/g;
    for (const m of content.matchAll(propMockRe)) {
      if (m[1]) stubs.add(`${m[1]}=${m[0].includes("vi.fn") ? "vi.fn()" : "jest.fn()"}`);
      if (stubs.size >= 6) break;
    }
    if (stubs.size === 0) return [];
    // Detect context provider name if present (`<OrderStorageContext.Provider` or `vi.mock(...)`)
    const ctxMatch = /<([A-Za-z_$][A-Za-z0-9_$]*Context)\.Provider\b/.exec(content);
    const target = ctxMatch?.[1] ?? basename(testDisplayPath);
    return [{
      testFile: testDisplayPath,
      target,
      stubs: [...stubs].slice(0, 5),
    }];
  } catch {
    return [];
  }
}

async function queryFastGitHistoryPins(projectRoot: string, canonicalPath: string, signal?: AbortSignal): Promise<string[]> {
  if (signal?.aborted) return [];
  const rel = relative(projectRoot, canonicalPath).replace(/\\/g, "/");
  if (!rel || rel.startsWith("..")) return [];
  const cacheKey = `${projectRoot}\0${rel}`;
  const cached = gitHistoryPinCache.get(cacheKey);
  if (cached && Date.now() - cached.at < GIT_PIN_CACHE_TTL_MS) {
    return cached.pins;
  }
  try {
    const { stdout } = await execFileP("git", ["log", "-n", "8", "--format=%h %s", "--", rel], {
      cwd: projectRoot,
      timeout: 220,
      maxBuffer: 32 * 1024,
      signal,
    });
    const pins: string[] = [];
    for (const line of String(stdout ?? "").split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (HISTORY_PIN_RE.test(trimmed)) {
        pins.push(trimmed.length > 72 ? `${trimmed.slice(0, 69)}...` : trimmed);
        if (pins.length >= 2) break;
      }
    }
    gitHistoryPinCache.set(cacheKey, { at: Date.now(), pins });
    return pins;
  } catch {
    return [];
  }
}

const OPS_SCALE_WARN_BYTES = 100 * 1024 * 1024; // 100 MB
const SQLITE_PATH_LITERAL_RE = /['"`]([^'"`\n\r\0]{1,240}\.(?:sqlite3?|db))['"`]/gi;

/** Check strict path containment inside `rootReal` (never allows `..` traversal or outside paths). */
function isInsideRoot(rootReal: string, candidateReal: string): boolean {
  if (candidateReal === rootReal) return true;
  const rel = relative(rootReal, candidateReal);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Verify `candidate` is a regular file strictly contained inside `canonRoot` without traversing or
 * following ANY symlink (uses `lstatSync` segment-by-segment + `realpathSync.native` containment).
 * Performs lexical containment check BEFORE any syscall so outside/autofs paths never get statted.
 */
function resolveContainedRegularFile(
  canonRoot: string,
  candidate: string,
): { realPath: string; size: number } | null {
  const resolved = resolve(candidate);
  if (!isInsideRoot(canonRoot, resolved)) return null;
  const rel = relative(canonRoot, resolved);
  if (!rel) return null;
  const parts = rel.split(sep).filter(Boolean);
  let cur = canonRoot;
  for (let i = 0; i < parts.length; i++) {
    cur = join(cur, parts[i]!);
    let lst;
    try {
      lst = lstatSync(cur);
    } catch {
      return null;
    }
    if (lst.isSymbolicLink()) return null;
    if (i === parts.length - 1) {
      if (!lst.isFile()) return null;
      let realPath: string;
      try {
        realPath = realpathSync.native(cur);
      } catch {
        return null;
      }
      if (!isInsideRoot(canonRoot, realPath)) return null;
      return { realPath, size: lst.size };
    }
    if (!lst.isDirectory()) return null;
  }
  return null;
}

/**
 * Live Ops Resource-Scale Preflight (`<1ms`, `lstatSync`-only — NEVER reads a single byte of DB contents!).
 * Flags existing workspace-contained regular `.sqlite`/`.sqlite3`/`.db` (+ `-wal`) files >= 100 MB
 * referenced in non-comment source/config string literals. Rejects symlinks & outside-repo paths with 0 stat leaks.
 */
export function detectOpsScaleWarnings(
  sourceText: string,
  canonicalPath: string,
  projectRoot: string,
): OpsScaleWarning[] {
  const warnings: OpsScaleWarning[] = [];
  const seenAbs = new Set<string>();
  let canonProjectRoot: string;
  try {
    canonProjectRoot = realpathSync.native(resolve(projectRoot));
  } catch {
    canonProjectRoot = resolve(projectRoot);
  }
  let canonFileDir: string;
  try {
    canonFileDir = realpathSync.native(dirname(canonicalPath));
  } catch {
    canonFileDir = dirname(canonicalPath);
  }

  // Mask comments before scanning so commented-out paths (e.g. `// /net/autofs/prod.sqlite`) are never touched.
  const commentFree = stripCommentsOnly(sourceText, extname(canonicalPath).toLowerCase());
  SQLITE_PATH_LITERAL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SQLITE_PATH_LITERAL_RE.exec(commentFree)) !== null) {
    const rawRef = m[1]?.trim();
    if (!rawRef || rawRef.includes("\0") || rawRef.includes("${")) continue;

    const candidates = isAbsolute(rawRef)
      ? [resolve(rawRef)]
      : [resolve(canonFileDir, rawRef), resolve(canonProjectRoot, rawRef)];

    for (const cand of candidates) {
      const info = resolveContainedRegularFile(canonProjectRoot, cand);
      if (!info) continue;
      if (seenAbs.has(info.realPath)) break;
      seenAbs.add(info.realPath);
      let totalBytes = info.size;
      const walInfo = resolveContainedRegularFile(canonProjectRoot, `${info.realPath}-wal`);
      if (walInfo) totalBytes += walInfo.size;
      if (totalBytes >= OPS_SCALE_WARN_BYTES) {
        const gb = (totalBytes / (1024 ** 3)).toFixed(2);
        const base = basename(info.realPath);
        warnings.push({
          path: info.realPath,
          basename: base,
          bytes: totalBytes,
          message: `[OPS SCALE WARNING: ${base} is ${gb} GB — synchronous SQLite / unbatched GC on an event loop will freeze requests]`,
        });
      }
      break;
    }
    if (warnings.length >= 4) break;
  }

  return warnings;
}

export async function buildFactualBoundaryInventory(params: {
  cwd: string;
  canonicalPath: string;
  projectRoot: string;
  symbolHint?: string;
  sourceText: string;
  callerCount?: number;
  testCallerCount?: number;
  negativeVerified?: boolean;
  includeGitPins?: boolean;
  signal?: AbortSignal;
}): Promise<FactualBoundaryInventory> {
  const { cwd, canonicalPath, projectRoot, symbolHint, signal } = params;
  const ext = extname(canonicalPath).toLowerCase();
  const cleanSource = stripLineNumberPrefix(params.sourceText);

  const contexts = extractReactContexts(cleanSource);
  const effects = extractRuntimeEffects(cleanSource, ext);

  const siblingRel = findSiblingTestFile(cwd, canonicalPath, projectRoot);
  const siblingAbs = siblingRel ? (siblingRel.startsWith("/") ? siblingRel : `${cwd}/${siblingRel}`) : undefined;
  const siblingMocks = siblingAbs && siblingRel ? extractSiblingTestMockPins(siblingAbs, siblingRel) : [];

  const historyPins = params.includeGitPins !== false
    ? await queryFastGitHistoryPins(projectRoot, canonicalPath, signal)
    : [];
  const opsScaleWarnings = detectOpsScaleWarnings(cleanSource, canonicalPath, projectRoot);

  const lines: string[] = [];
  const boundaryParts: string[] = [];
  if (symbolHint) boundaryParts.push(`symbol: ${symbolHint}`);
  if (contexts.length > 0) {
    const ctxStr = contexts
      .slice(0, 3)
      .map(c => c.fields.length > 0 ? `${c.context}.{${c.fields.slice(0, 4).join(", ")}${c.fields.length > 4 ? ", ..." : ""}}` : c.context)
      .join(", ");
    boundaryParts.push(`ctx: ${ctxStr}`);
  }
  if (effects.length > 0) {
    boundaryParts.push(`effects: ${effects.slice(0, 6).join(", ")}${effects.length > 6 ? ` (+${effects.length - 6})` : ""}`);
  }
  if (boundaryParts.length > 0 && (contexts.length > 0 || effects.length > 0)) {
    lines.push(`[Boundary: ${boundaryParts.join(" · ")}]`);
  }

  if (siblingMocks.length > 0) {
    const mockSummary = siblingMocks
      .map(m => `${m.testFile} stubs ${m.target}.{${m.stubs.join(", ")}}`)
      .join("; ");
    lines.push(`[Test mocks: ${mockSummary}]`);
  }

  if (typeof params.callerCount === "number" && params.callerCount === 0) {
    const testPart = typeof params.testCallerCount === "number"
      ? `${params.testCallerCount} in-repo test${params.testCallerCount === 1 ? "" : "s"}`
      : "0 in-repo tests";
    const proofNote = params.negativeVerified
      ? "external/dynamic callers unverified"
      : "external/hidden callers unverified";
    lines.push(`[Callers & Tests: 0 static prod callers · ${testPart} (${proofNote})]`);
  }

  if (historyPins.length > 0) {
    lines.push(`[History pins: ${historyPins.join(" | ")}]`);
  }

  for (const w of opsScaleWarnings) {
    lines.push(w.message);
  }

  return {
    ...(symbolHint ? { symbol: symbolHint } : {}),
    contexts,
    effects,
    siblingMocks,
    historyPins,
    opsScaleWarnings,
    lines,
  };
}

export const collectBoundaryInventory = buildFactualBoundaryInventory;
