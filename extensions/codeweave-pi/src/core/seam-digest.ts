import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  CODE_EDGE_EXTS,
  escapeRegExp,
  findGoModuleInfo,
  getMarkdownDocIndex,
  isTestLikePath,
  JS_TS_EXTS,
  toDisplayRel,
} from "./edges-footer.ts";
import {
  collectWorkspaceCodeFiles,
  extractGoInterfaces,
  extractGoPackageAlias,
  extractGoParamArityFromLines,
} from "./graph-primitives.ts";
import { graphQueryWithPiNav, graphSyncWithPiNav } from "./pi-nav-native.ts";
import { canonicalExistingPath } from "./path-resolve.ts";
import { detectNearestPackageRoot, detectProjectRoot } from "./project-root.ts";
import { blankOutStringsAndComments, stripCommentsOnly } from "./source-mask.ts";
import { normalizeToLF, stripBom } from "./text-normalize.ts";
import {
  evaluateArchitecturalPromises,
  VACUOUS_PROMISE_BADGE,
  type ArchitecturalPromisesResult,
} from "./architectural-promises.ts";
import { detectDeadLocalSymbols } from "./verify-closeout.ts";
import { auditTestFiles } from "./test-slop-audit.ts";
import { runVerifyClaims } from "./epistemic-claims.ts";
import {
  auditOrphanAddedConfigKeys,
  auditRuleConfigReachability,
  classifyNonCodeFileRole,
  type OrphanConfigKeyFinding,
  type RuleConfigFinding,
} from "./rule-reachability.ts";
import { buildStateMap, stripCommentsPreserveLines, type StateMapResult } from "./state-map.ts";
import { auditContestedBoundariesOnDiff, type ContestedBoundariesDiffReport } from "./contested-boundaries.ts";
export { auditOrphanAddedConfigKeys, auditRuleConfigReachability, classifyNonCodeFileRole, type OrphanConfigKeyFinding, type RuleConfigFinding };

const execFileP = promisify(execFile);
const MAX_READ_BYTES = 512 * 1024;
const MAX_CACHE_BYTES = 24 * 1024 * 1024;
const DEFAULT_MAX_FILES = 2500;
const DEFAULT_MAX_DIRS = 1000;
const DEFAULT_WALK_DEADLINE_MS = 500;
const GIT_TIMEOUT_MS = 3_000;
const UNTRACKED_ARTIFACT_LARGE_BYTES = 1024 * 1024;

const MIGRATION_FILE_RE = /(?:^|\/)migrations?\/.*\.(?:sql|go|ts|js|py)$/i;
const COMPOSITION_AUTH_RE = /(?:^|\/)(?:cmd\/|gateway\/|middleware\/|authn?\/|main\.[^/]+$|http[^/]*\.[^/]+$|grpc[^/]*\.[^/]+$|router[^/]*\.[^/]+$|server[^/]*\.[^/]+$|authn?[^/]*\.[^/]+$|cors[^/]*\.[^/]+$)/i;
const CONTRACT_SCHEMA_RE = /(?:\.proto$|(?:^|\/)(?:openapi|swagger)\.(?:ya?ml|json)$)/i;
const GENERATED_TWIN_RE = /(?:\.pb\.go$|_grpc\.pb\.go$|\.pb\.ts$|\.gen\.ts$|\.gen\.go$)/i;
const IGNORED_UNTRACKED_RE = /(?:^|\/)(?:\.cache|\.pi)\//;
const SEAM_SCAN_EXTS = new Set([...CODE_EDGE_EXTS, ".proto", ".sql", ".yaml", ".yml", ".json", ".md", ".mdx"]);
const GENERIC_STDLIB_GO_METHODS = new Set(["Error", "String", "Close", "Read", "Write", "ServeHTTP"]);
const IMPLICIT_INTERFACE_METHODS = new Set([
  "MarshalJSON", "UnmarshalJSON", "MarshalText", "UnmarshalText",
  "MarshalBinary", "UnmarshalBinary", "Error", "String", "GoString",
  "ServeHTTP", "Unwrap", "Is", "As", "Scan", "Value", "ProtoMessage", "Reset",
]);
const TEXT_SCRIPT_EXTS = new Set([".sh", ".bash", ".zsh", ".fish", ".py", ".rb", ".pl", ".mjs", ".cjs", ".js", ".ts", ".mts"]);
const GENERIC_DOC_TOPIC_TOKENS = new Set([
  "server", "handler", "types", "store", "common", "internal", "test", "tests",
  "utils", "util", "index", "config", "http", "grpc", "errors", "error", "client",
  "service", "services", "model", "models", "core", "base", "main", "cmd", "pkg",
  "src", "lib", "api", "app", "data", "testdata", "spec", "specs", "source",
  "gateway", "backend", "router", "middleware", "helper", "helpers", "mock",
  "mocks", "fixture", "fixtures", "readme", "memo", "architecture", "development",
  "yaml", "json", "proto", "file", "files", "default", "local", "schema",
  "validation", "evaluator", "event", "events", "stream", "streams", "ratelimit",
  "openapi", "swagger",
]);
const SKIP_TOPIC_DOC_BASENAMES = new Set([
  "changelog.md", "changelog.template.md", "code_of_conduct.md", "contributing.md",
  "deprecations.md", "license.md", "release.md", "security.md",
]);
const SKIP_TOPIC_DOC_DIRS = new Set([
  ".git", ".cache", ".pi", "node_modules", "vendor", "dist", "build", "target",
  "testdata", "fixtures", "__pycache__", ".venv", "venv",
]);
const GENERIC_CONFIG_FIELD_NAMES = new Set([
  "Error", "String", "Context", "Version", "Handler", "Server", "Client", "Logger",
  "Config", "Router", "Request", "Response", "Status", "Header", "Method", "Body",
  "Path", "Name", "Type", "Value", "Key", "Data", "Enabled", "Default", "Info",
  "Options", "Params", "Result", "State", "Store", "Backend", "Metadata",
]);
const CALLABLE_DECL_KINDS = new Set(["function", "method", "fn", "def"]);
const JS_RESOLVE_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

export interface SeamExportedSurfaceItem {
  path: string;
  symbol: string;
  kind: string;
  line: number;
  change: "added" | "modified";
  prodCallers: number;
  testCallers: number;
  unwiredInProd: boolean;
  implicitInterface?: boolean;
  sampleProdCallers?: string[];
  sampleTestCallers?: string[];
}

export interface SeamParallelImplementationEntry {
  name: string;
  path: string;
  status: "modified+tested" | "modified-untested" | "untouched";
}

export interface SeamParallelImplementationGroup {
  abstraction: string;
  kind: "go_interface" | "go_embedded_struct" | "ts_interface" | "ts_base_class" | "rust_trait";
  matchKind?: "heuristic_method_set";
  definedIn: string;
  implementers: SeamParallelImplementationEntry[];
}

export interface SeamCompositionSiblingDir {
  dir: string;
  touched: string[];
  untouched: string[];
}

export interface SeamReferencedConfigSibling {
  file: string;
  accessedVia: string;
  from: string;
}

export interface SeamCompositionAndAuthTouches {
  touched: string[];
  importingTouched: string[];
  siblingDirs: SeamCompositionSiblingDir[];
  referencedConfigSiblings?: SeamReferencedConfigSibling[];
}

export interface SeamMigrationEntry {
  path: string;
  status: "modified_committed" | "added_new";
  commitsInRange?: number;
  untouchedSiblingDirs?: string[];
}

export interface SeamContractTwinGroup {
  source: string;
  twins: Array<{ path: string; status: "touched" | "untouched" }>;
}

export interface SeamSchemaAndMigrationSeams {
  migrations: SeamMigrationEntry[];
  contractTwins: SeamContractTwinGroup[];
}

export interface SeamSubsystemDocEntry {
  path: string;
  status: "updated" | "untouched";
  forDir: string;
}

export interface SeamAlert {
  kind:
    | "split-brain-impl"
    | "test-only-export"
    | "untracked-artifact"
    | "promise-violation"
    | "vacuous-promise"
    | "unconstrained-spec-choice"
    | "dead-local-symbol"
    | "test-audit"
    | "doc-claim-broken"
    | "unreferenced-rule-config"
    | "rule-reader-guarded"
    | "orphan-config-key"
    | "shared-state-writers"
    | "incomplete-extraction"
    | "tramp-data-forwarding"
    | "post-await-unguarded-sink"
    | "competing-state-authority"
    | "entrypoint-cone-growth";
  severity: "blocker" | "warning";
  message: string;
  paths?: string[];
}

export interface SeamUntrackedArtifact {
  path: string;
  bytes: number;
  sizeLabel: string;
  reason: "binary" | "executable" | "large";
}

export interface SeamDigestData {
  alerts: SeamAlert[];
  untrackedArtifacts?: SeamUntrackedArtifact[];
  exportedSurface: SeamExportedSurfaceItem[];
  parallelImplementations: SeamParallelImplementationGroup[];
  compositionAndAuthTouches: SeamCompositionAndAuthTouches;
  schemaAndMigrationSeams: SeamSchemaAndMigrationSeams;
  subsystemDocs: SeamSubsystemDocEntry[];
  promises?: ArchitecturalPromisesResult;
  ruleConfigFindings?: RuleConfigFinding[];
  stateMaps?: StateMapResult[];
  contestedBoundaries?: ContestedBoundariesDiffReport;
  scanned: number;
  capped: boolean;
  timedOut: boolean;
  complete: boolean;
  elapsedMs: number;
}

export interface SeamDigestResult {
  ok: boolean;
  status: "success" | "warning" | "error";
  complete: boolean;
  source: string;
  scope?: string;
  changed: string[];
  untrackedFiles?: string[];
  seams: SeamDigestData;
  text: string;
  error?: string;
}

export interface SeamDigestOptions {
  root: string;
  source?: string;
  scope?: string;
  includeUntracked?: boolean;
  signal?: AbortSignal;
  maxFiles?: number;
  maxDirs?: number;
  deadlineMs?: number;
}

interface ChangedFileEntry {
  status: string;
  path: string;
  previousPath?: string;
}

interface LineRange {
  start: number;
  end: number;
}

interface ExportedDecl {
  symbol: string;
  matchName: string;
  receiver?: string;
  isDefault?: boolean;
  kind: string;
  start: number;
  end: number;
}

// ---------------------------------------------------------------------------
// Git Diff, Pure-Index Staged Loader, & Streaming Hunk Range Parser
// ---------------------------------------------------------------------------
function normRel(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

function buildGitDiffArgs(source: string | undefined, scope: string | undefined, mode: "name-status" | "patch"): string[] {
  const args = ["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-relative"];
  if (mode === "name-status") args.push("--name-status", "-z");
  else args.push("--unified=0", "--src-prefix=a/", "--dst-prefix=b/");
  const cleanSource = source?.trim();
  if (cleanSource === "staged") args.push("--cached");
  else if (cleanSource && cleanSource !== "uncommitted") args.push("--end-of-options", cleanSource);
  if (scope?.trim()) args.push("--", scope.trim());
  return args;
}

function parseNameStatusZ(raw: string): ChangedFileEntry[] {
  const tokens = raw.split("\0");
  const out: ChangedFileEntry[] = [];
  for (let i = 0; i < tokens.length; ) {
    const code = tokens[i++];
    if (!code) break;
    const status = code[0] ?? "M";
    if (status === "R" || status === "C") {
      const prev = tokens[i++];
      const next = tokens[i++];
      if (next) out.push({ status, path: normRel(next), previousPath: prev ? normRel(prev) : undefined });
    } else {
      const next = tokens[i++];
      if (next) out.push({ status, path: normRel(next) });
    }
  }
  return out;
}

/** Stream `git diff --unified=0` line-by-line so huge diffs (>70 MB) use O(hunks) memory and never hit maxBuffer. */
function streamChangedRangesByFile(
  root: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<
  | {
      ok: true;
      ranges: Map<string, LineRange[]>;
      addedRanges: Map<string, LineRange[]>;
      pureAddedRanges: Map<string, LineRange[]>;
      deletionAnchors: Map<string, number[]>;
    }
  | { ok: false; error: string }
> {
  return new Promise(resolvePromise => {
    const ranges = new Map<string, LineRange[]>();
    const addedRanges = new Map<string, LineRange[]>();
    const pureAddedRanges = new Map<string, LineRange[]>();
    const deletionAnchors = new Map<string, number[]>();
    let currentFile: string | undefined;
    let carry = "";
    let stderr = "";
    let settled = false;
    const child = spawn("git", args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
    const finish = (
      res:
        | {
            ok: true;
            ranges: Map<string, LineRange[]>;
            addedRanges: Map<string, LineRange[]>;
            pureAddedRanges: Map<string, LineRange[]>;
            deletionAnchors: Map<string, number[]>;
          }
        | { ok: false; error: string },
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolvePromise(res);
    };
    const onAbort = () => {
      try { child.kill("SIGTERM"); } catch {}
      finish({ ok: true, ranges, addedRanges, pureAddedRanges, deletionAnchors });
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      try { child.kill("SIGTERM"); } catch {}
      finish({ ok: false, error: `git diff timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    timer.unref?.();
    const processLine = (line: string) => {
      if (line.startsWith("+++ ")) {
        const dest = line.slice(4).trim();
        currentFile = dest === "/dev/null" ? undefined : normRel(dest.startsWith("b/") ? dest.slice(2) : dest);
      } else if (currentFile && line.startsWith("@@ ")) {
        const m = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
        if (m) {
          const oldCount = m[1] !== undefined ? Number(m[1]) : 1;
          const rawStart = Number(m[2]);
          const count = m[3] !== undefined ? Number(m[3]) : 1;
          if (count > 0) {
            const start = Math.max(1, rawStart);
            const end = start + count - 1;
            let list = ranges.get(currentFile);
            if (!list) { list = []; ranges.set(currentFile, list); }
            list.push({ start, end });
            let addedList = addedRanges.get(currentFile);
            if (!addedList) { addedList = []; addedRanges.set(currentFile, addedList); }
            addedList.push({ start, end });
            if (oldCount === 0) {
              let pureList = pureAddedRanges.get(currentFile);
              if (!pureList) { pureList = []; pureAddedRanges.set(currentFile, pureList); }
              pureList.push({ start, end });
            }
          } else {
            // Pure deletion hunk (`+N,0`): deletion occurred after line N; do not mark line N itself as added/modified!
            let anchors = deletionAnchors.get(currentFile);
            if (!anchors) { anchors = []; deletionAnchors.set(currentFile, anchors); }
            anchors.push(rawStart);
          }
        }
      }
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      const text = carry + chunk;
      let start = 0;
      for (let i = 0; i < text.length; i++) {
        if (text.charCodeAt(i) === 10) {
          processLine(text.slice(start, i).replace(/\r$/, ""));
          start = i + 1;
        }
      }
      carry = text.slice(start);
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 2048) stderr += chunk;
    });
    child.on("error", err => finish({ ok: false, error: err.message }));
    child.on("close", code => {
      if (carry) processLine(carry.replace(/\r$/, ""));
      if (code === 0) finish({ ok: true, ranges, addedRanges, pureAddedRanges, deletionAnchors });
      else finish({ ok: false, error: stderr.trim() || `git diff exited with code ${code}` });
    });
  });
}

async function resolveBaseAndEndRefs(
  root: string,
  source: string | undefined,
  signal?: AbortSignal,
): Promise<{ baseRef: string; endRef?: string; isStaged: boolean }> {
  const clean = source?.trim();
  if (clean === "staged") return { baseRef: "HEAD", isStaged: true };
  if (!clean || clean === "uncommitted") return { baseRef: "HEAD", isStaged: false };
  if (clean.includes("...")) {
    const [left, right] = clean.split("...");
    const leftRef = (left || "HEAD").trim();
    const rightRef = (right || "HEAD").trim();
    try {
      const { stdout } = await execFileP("git", ["merge-base", leftRef, rightRef], {
        cwd: root, encoding: "utf8", timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024, signal,
      });
      return { baseRef: stdout.trim() || leftRef, endRef: rightRef, isStaged: false };
    } catch {
      return { baseRef: leftRef, endRef: rightRef, isStaged: false };
    }
  }
  if (clean.includes("..")) {
    const [left, right] = clean.split("..");
    return { baseRef: (left || "HEAD").trim(), endRef: (right || "HEAD").trim(), isStaged: false };
  }
  return { baseRef: clean, isStaged: false };
}

async function gitObjectExistsAtRef(root: string, ref: string, relPath: string, signal?: AbortSignal): Promise<boolean> {
  try {
    await execFileP("git", ["cat-file", "-e", `${ref}:${normRel(relPath)}`], {
      cwd: root, encoding: "utf8", timeout: 800, maxBuffer: 64 * 1024, signal,
    });
    return true;
  } catch {
    return false;
  }
}

async function countCommitsInRangeForPath(root: string, source: string | undefined, relPath: string, signal?: AbortSignal): Promise<number> {
  const clean = source?.trim();
  if (!clean || !clean.includes("..")) return 0;
  try {
    const { stdout } = await execFileP("git", ["log", "--format=%H", "--end-of-options", clean, "--", normRel(relPath)], {
      cwd: root, encoding: "utf8", timeout: 1_200, maxBuffer: 64 * 1024, signal,
    });
    return stdout.split(/\r?\n/).filter(Boolean).length;
  } catch {
    return 0;
  }
}

async function readGitBlob(root: string, revSpec: string, signal?: AbortSignal): Promise<string | undefined> {
  try {
    const { stdout } = await execFileP("git", ["show", revSpec], {
      cwd: root, encoding: "utf8", timeout: 1_200, maxBuffer: MAX_READ_BYTES * 2, signal,
    });
    if (Buffer.byteLength(stdout, "utf8") > MAX_READ_BYTES) return undefined;
    return normalizeToLF(stripBom(stdout).text);
  } catch {
    return undefined;
  }
}

function readDiskText(absPath: string): string | undefined {
  try {
    if (!existsSync(absPath)) return undefined;
    const st = statSync(absPath);
    if (!st.isFile() || st.size > MAX_READ_BYTES) return undefined;
    return normalizeToLF(stripBom(readFileSync(absPath, "utf8")).text);
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Exported Declaration Extraction (Masked 1:1 — zero string/comment noise)
// ---------------------------------------------------------------------------
function rangesOverlap(aStart: number, aEnd: number, ranges: readonly LineRange[]): boolean {
  for (const r of ranges) {
    if (aStart <= r.end && aEnd >= r.start) return true;
  }
  return false;
}

function findDeclEndLine(lines: readonly string[], startIdx: number, ext: string): number {
  if (ext === ".py" || ext === ".pyi") {
    const baseIndent = (lines[startIdx] ?? "").match(/^(\s*)/)?.[1]?.length ?? 0;
    let lastNonEmpty = startIdx;
    for (let i = startIdx + 1; i < Math.min(lines.length, startIdx + 300); i++) {
      const row = lines[i]!;
      if (!row.trim()) continue;
      const ind = row.match(/^(\s*)/)?.[1]?.length ?? 0;
      if (ind <= baseIndent) break;
      lastNonEmpty = i;
    }
    return lastNonEmpty + 1;
  }
  let depth = 0;
  let sawBrace = false;
  for (let i = startIdx; i < Math.min(lines.length, startIdx + 400); i++) {
    for (const ch of lines[i]!) {
      if (ch === "{") { depth++; sawBrace = true; }
      else if (ch === "}") {
        depth--;
        if (sawBrace && depth <= 0) return i + 1;
      }
    }
    if (!sawBrace && i > startIdx + 4) return startIdx + 1;
  }
  return Math.min(lines.length, startIdx + 1);
}

function extractExportedDeclarations(masked: string, ext: string): ExportedDecl[] {
  const lines = masked.split("\n");
  const out: ExportedDecl[] = [];
  const seen = new Set<string>();
  const add = (decl: ExportedDecl) => {
    const key = `${decl.symbol}:${decl.start}`;
    if (!seen.has(key)) { seen.add(key); out.push(decl); }
  };

  if (ext === ".go") {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const meth = /^\s*func\s*\(\s*(?:[A-Za-z_]\w*\s+)?\*?([A-Za-z_]\w*)(?:\[[^\]]+\])?\s*\)\s*([A-Z][A-Za-z0-9_]*)\s*\(/.exec(line);
      if (meth) {
        add({ symbol: `${meth[1]!}.${meth[2]!}`, matchName: meth[2]!, receiver: meth[1]!, kind: "method", start: i + 1, end: findDeclEndLine(lines, i, ext) });
        continue;
      }
      const fn = /^\s*func\s+([A-Z][A-Za-z0-9_]*)\s*(?:\[|\()/.exec(line);
      if (fn) {
        add({ symbol: fn[1]!, matchName: fn[1]!, kind: "function", start: i + 1, end: findDeclEndLine(lines, i, ext) });
        continue;
      }
      const typ = /^\s*type\s+([A-Z][A-Za-z0-9_]*)\s+(?:(\[[^\]]+\]\s*)?(struct|interface)\b|\S)/.exec(line);
      if (typ) {
        const kind = typ[3] === "struct" ? "struct" : typ[3] === "interface" ? "interface" : "type";
        add({ symbol: typ[1]!, matchName: typ[1]!, kind, start: i + 1, end: findDeclEndLine(lines, i, ext) });
      }
    }
    return out;
  }

  if (JS_TS_EXTS.has(ext)) {
    const localDecls = new Map<string, { kind: string; start: number; end: number }>();
    const standaloneExports = new Set<string>();
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const expClause = /^\s*export\s*\{([^}]+)\}\s*;?\s*$/.exec(line);
      if (expClause) {
        for (const seg of expClause[1]!.split(",")) {
          const m = /^\s*(?:type\s+)?([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?\s*$/.exec(seg);
          if (m) standaloneExports.add(m[1]!);
        }
        continue;
      }
      const expDef = /^\s*export\s+(default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(function\*?|class|interface|type|const|let|var|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(line);
      if (expDef) {
        const isDefault = Boolean(expDef[1]);
        const rawKind = expDef[2]!.replace(/\*$/, "");
        const name = expDef[3]!;
        const end = findDeclEndLine(lines, i, ext);
        add({ symbol: name, matchName: name, isDefault, kind: rawKind, start: i + 1, end });
        if (rawKind === "class" && end > i + 1) {
          let classDepth = 0;
          for (let j = i; j < end; j++) {
            const row = lines[j]!;
            if (j > i && classDepth === 1) {
              const cm = /^\s*(?:(public|private|protected)\s+)?(?:static\s+)?(?:async\s+)?(?:get\s+|set\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]+>)?\s*\(/.exec(row);
              if (cm && cm[1] !== "private" && cm[1] !== "protected") {
                const mName = cm[2]!;
                if (mName !== "constructor" && !/^(?:if|for|while|switch|catch|return)$/.test(mName)) {
                  add({ symbol: `${name}.${mName}`, matchName: mName, receiver: name, kind: "method", start: j + 1, end: findDeclEndLine(lines, j, ext) });
                }
              }
            }
            for (const ch of row) {
              if (ch === "{") classDepth++;
              else if (ch === "}") classDepth--;
            }
          }
        }
        continue;
      }
      const local = /^\s*(?:async\s+)?(function\*?|class|interface|type|const|let|var|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(line);
      if (local) {
        localDecls.set(local[2]!, { kind: local[1]!.replace(/\*$/, ""), start: i + 1, end: findDeclEndLine(lines, i, ext) });
      }
    }
    for (const name of standaloneExports) {
      const ld = localDecls.get(name);
      if (ld) add({ symbol: name, matchName: name, kind: ld.kind, start: ld.start, end: ld.end });
    }
    return out;
  }

  if (ext === ".rs") {
    let activeImpl: { typeName: string; endLine: number } | undefined;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (activeImpl && i + 1 > activeImpl.endLine) activeImpl = undefined;
      const implM = /^\s*impl(?:<[^>]+>)?\s+(?:[A-Za-z_][A-Za-z0-9_:<>]*\s+for\s+)?([A-Za-z_][A-Za-z0-9_]*)/.exec(line);
      if (implM) {
        activeImpl = { typeName: implM[1]!, endLine: findDeclEndLine(lines, i, ext) };
        continue;
      }
      const pubM = /^\s*pub(?:\([^)]*\))?\s+(?:async\s+)?(?:unsafe\s+)?(fn|struct|enum|trait|type|const)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(line);
      if (pubM) {
        const kind = pubM[1] === "fn" ? (activeImpl ? "method" : "fn") : pubM[1]!;
        const name = pubM[2]!;
        const sym = activeImpl && pubM[1] === "fn" ? `${activeImpl.typeName}.${name}` : name;
        add({ symbol: sym, matchName: name, ...(activeImpl ? { receiver: activeImpl.typeName } : {}), kind, start: i + 1, end: findDeclEndLine(lines, i, ext) });
      }
    }
    return out;
  }

  if (ext === ".py" || ext === ".pyi") {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const m = /^(?:async\s+)?(def|class)\s+([A-Za-z][A-Za-z0-9_]*)\b/.exec(line);
      if (m && !m[2]!.startsWith("_")) {
        add({ symbol: m[2]!, matchName: m[2]!, kind: m[1] === "def" ? "def" : "class", start: i + 1, end: findDeclEndLine(lines, i, ext) });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Unified Non-Import Line Masking & Polyglot Import-Gated Reference Matcher
// ---------------------------------------------------------------------------
function stripImportStatementsFromMasked(masked: string, ext: string): string[] {
  const lines = masked.split("\n");
  const out = [...lines];
  if (JS_TS_EXTS.has(ext)) {
    let inMulti = false;
    for (let i = 0; i < out.length; i++) {
      const t = out[i]!.trim();
      if (inMulti) {
        if (/\bfrom\b|;/.test(t)) inMulti = false;
        out[i] = "";
      } else if (/^(?:import|export)\s+(?:type\s+)?(?:\*|\{|[A-Za-z_$])/.test(t)) {
        const isReexport = /^export\s+(?:type\s+)?(?:\*|\{)/.test(t) && (/\bfrom\b/.test(t) || /^export\s+(?:type\s+)?\{[^}]*$/.test(t));
        const isImport = t.startsWith("import") && !/^import\s*\(/.test(t);
        if (isImport || isReexport) {
          if (!/\bfrom\b/.test(t) && !/;\s*$/.test(t) && !/^import\s+['"]/.test(t)) inMulti = true;
          out[i] = "";
        }
      }
    }
  } else if (ext === ".py" || ext === ".pyi") {
    let inParen = false;
    for (let i = 0; i < out.length; i++) {
      const t = out[i]!.trim();
      if (inParen) {
        if (t.includes(")")) inParen = false;
        out[i] = "";
      } else if (/^(?:from\s+\S+\s+import\b|import\s+)/.test(t)) {
        if (t.includes("(") && !t.includes(")")) inParen = true;
        out[i] = "";
      }
    }
  } else if (ext === ".rs") {
    let inUse = false;
    for (let i = 0; i < out.length; i++) {
      const t = out[i]!.trim();
      if (inUse) {
        if (t.includes(";")) inUse = false;
        out[i] = "";
      } else if (/^(?:pub(?:\([^)]*\))?\s+)?use\s+/.test(t)) {
        if (!t.includes(";")) inUse = true;
        out[i] = "";
      }
    }
  } else if (ext === ".go") {
    let inImpBlock = false;
    for (let i = 0; i < out.length; i++) {
      const t = out[i]!.trim();
      if (inImpBlock) {
        if (t.startsWith(")")) inImpBlock = false;
        out[i] = "";
      } else if (/^import\s*\(/.test(t)) {
        if (!t.includes(")")) inImpBlock = true;
        out[i] = "";
      } else if (/^import\s+/.test(t)) {
        out[i] = "";
      }
    }
  }
  return out;
}

function lineHitsOutsideSpans(
  lines: readonly string[],
  re: RegExp,
  excludedSpans: readonly LineRange[] | undefined,
  skipEmpty = false,
): boolean {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (skipEmpty && !line) continue;
    if (!re.test(line)) continue;
    const lineNo = i + 1;
    if (excludedSpans && excludedSpans.some(s => lineNo >= s.start && lineNo <= s.end)) continue;
    return true;
  }
  return false;
}

interface JsImportClause {
  specifier: string;
  isReexport: boolean;
  defaultAlias?: string;
  namespaceAlias?: string;
  named: Array<{ exported: string; local: string }>;
  star: boolean;
}

function parseJsImportClauses(commentFree: string): JsImportClause[] {
  const out: JsImportClause[] = [];
  const stmtRe = /\b(import|export)\s+(?:type\s+)?([\s\S]{1,400}?)\s+from\s+['"]([^'"\n]+)['"]/g;
  for (const m of commentFree.matchAll(stmtRe)) {
    const isReexport = m[1] === "export";
    const clause = m[2]!.trim();
    const specifier = m[3]!;
    const entry: JsImportClause = { specifier, isReexport, named: [], star: false };
    if (/^\*$/.test(clause)) {
      entry.star = true;
    } else {
      const ns = /\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(clause);
      if (ns) entry.namespaceAlias = ns[1];
      const def = /^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*,|$)/.exec(clause);
      if (def && def[1] !== "type") entry.defaultAlias = def[1];
      const brace = /\{([\s\S]*?)\}/.exec(clause);
      if (brace) {
        for (const seg of brace[1]!.split(",")) {
          const nm = /^\s*(?:type\s+)?([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?\s*$/.exec(seg);
          if (nm) entry.named.push({ exported: nm[1]!, local: nm[2] ?? nm[1]! });
        }
      }
    }
    out.push(entry);
  }
  for (const m of commentFree.matchAll(/(?:const|let|var)\s+(?:(\{[\s\S]{1,240}?\})|([A-Za-z_$][A-Za-z0-9_$]*))\s*=\s*(?:await\s+)?(?:require|import)\s*\(\s*['"]([^'"\n]+)['"]\s*\)/g)) {
    const entry: JsImportClause = { specifier: m[3]!, isReexport: false, named: [], star: false };
    if (m[2]) { entry.defaultAlias = m[2]; entry.namespaceAlias = m[2]; }
    if (m[1]) {
      for (const seg of m[1].slice(1, -1).split(",")) {
        const nm = /^\s*([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*:\s*([A-Za-z_$][A-Za-z0-9_$]*))?\s*$/.exec(seg);
        if (nm) entry.named.push({ exported: nm[1]!, local: nm[2] ?? nm[1]! });
      }
    }
    out.push(entry);
  }
  return out;
}

function readNearestPackageName(fileCanon: string, rootCanon: string): string | undefined {
  let dir = dirname(fileCanon);
  for (let i = 0; i < 8; i++) {
    const pkgPath = join(dir, "package.json");
    if (existsSync(pkgPath)) {
      try {
        const parsed = JSON.parse(readFileSync(pkgPath, "utf8"));
        if (typeof parsed?.name === "string" && parsed.name.trim()) return parsed.name.trim();
      } catch {}
    }
    if (dir === rootCanon || dirname(dir) === dir) break;
    dir = dirname(dir);
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Non-Graph Seam Helpers: Artifacts, Migrations, Docs, & Status Classification
// ---------------------------------------------------------------------------
function classifyImplStatus(
  implRel: string,
  changedSet: Set<string>,
  changedDirsWithTests: Set<string>,
  allImplFiles?: Set<string>,
): "modified+tested" | "modified-untested" | "untouched" {
  const modified = changedSet.has(implRel) || Boolean(allImplFiles && [...allImplFiles].some(f => changedSet.has(f)));
  if (!modified) return "untouched";
  const dir = dirname(implRel).replace(/\\/g, "/");
  if (changedDirsWithTests.has(dir === "." ? "" : dir)) return "modified+tested";
  const ext = extname(implRel);
  const stem = basename(implRel, ext);
  const prefix = dir === "." ? "" : `${dir}/`;
  const testCandidates = [
    `${prefix}${stem}_test${ext}`,
    `${prefix}${stem}.test${ext}`,
    `${prefix}${stem}.spec${ext}`,
    `${prefix}${stem}.test.ts`,
    `${prefix}${stem}.test.mjs`,
  ];
  return testCandidates.some(c => changedSet.has(c)) ? "modified+tested" : "modified-untested";
}

function formatArtifactSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function inspectUntrackedArtifact(absPath: string, relPath: string): SeamUntrackedArtifact | undefined {
  let st;
  try {
    st = statSync(absPath);
    if (!st.isFile()) return undefined;
  } catch {
    return undefined;
  }
  const buf = Buffer.alloc(Math.min(512, st.size));
  let n = 0;
  try {
    const fd = openSync(absPath, "r");
    try { n = readSync(fd, buf, 0, buf.length, 0); } finally { closeSync(fd); }
  } catch {
    return undefined;
  }
  const head = buf.subarray(0, n);
  const ext = extname(relPath).toLowerCase();
  const isElf = n >= 4 && head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46;
  const isMachO = n >= 4 && (
    (head[0] === 0xfe && head[1] === 0xed && head[2] === 0xfa && (head[3] === 0xce || head[3] === 0xcf))
    || ((head[0] === 0xce || head[0] === 0xcf) && head[1] === 0xfa && head[2] === 0xed && head[3] === 0xfe)
    || (head[0] === 0xca && head[1] === 0xfe && head[2] === 0xba && head[3] === 0xbe)
  );
  const isPe = n >= 2 && head[0] === 0x4d && head[1] === 0x5a && (ext === ".exe" || ext === ".dll");
  const hasNul = head.includes(0x00);
  const isBinary = isElf || isMachO || isPe || hasNul;
  const isShebangScript = n >= 2 && head[0] === 0x23 && head[1] === 0x21 && TEXT_SCRIPT_EXTS.has(ext);
  const isExec = (st.mode & 0o111) !== 0 && !isShebangScript;
  const isLarge = st.size > UNTRACKED_ARTIFACT_LARGE_BYTES;
  if (!isBinary && !isExec && !isLarge) return undefined;
  const reason: SeamUntrackedArtifact["reason"] = isBinary ? "binary" : isExec ? "executable" : "large";
  return { path: relPath, bytes: st.size, sizeLabel: formatArtifactSize(st.size), reason };
}

function findUntouchedSiblingMigrationDirs(
  canonRoot: string,
  migrationRelPath: string,
  changedPaths: readonly string[],
  stagedFileSet?: Set<string>,
): string[] {
  const dirRel = dirname(normRel(migrationRelPath)).replace(/\\/g, "/");
  if (!dirRel || dirRel === ".") return [];
  const parentRel = dirname(dirRel).replace(/\\/g, "/");
  const selfDirName = basename(dirRel);
  const siblings: string[] = [];

  if (stagedFileSet) {
    const sibDirs = new Set<string>();
    const prefix = parentRel === "." ? "" : `${parentRel}/`;
    for (const rel of stagedFileSet) {
      if (prefix && !rel.startsWith(prefix)) continue;
      const rest = prefix ? rel.slice(prefix.length) : rel;
      const slash = rest.indexOf("/");
      if (slash <= 0) continue;
      const sibName = rest.slice(0, slash);
      if (sibName === selfDirName || sibName.startsWith(".")) continue;
      if (MIGRATION_FILE_RE.test(rel)) sibDirs.add(prefix ? `${parentRel}/${sibName}` : sibName);
    }
    for (const sibRel of [...sibDirs].sort()) {
      if (!changedPaths.some(p => p.startsWith(`${sibRel}/`))) siblings.push(sibRel);
    }
    return siblings;
  }

  const parentAbs = parentRel === "." ? canonRoot : join(canonRoot, parentRel);
  try {
    const ents = readdirSync(parentAbs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of ents) {
      if (!ent.isDirectory() || ent.name === selfDirName || ent.name.startsWith(".")) continue;
      const sibRel = parentRel === "." ? ent.name : `${parentRel}/${ent.name}`;
      let hasMig = false;
      try {
        for (const f of readdirSync(join(parentAbs, ent.name), { withFileTypes: true })) {
          if (f.isFile() && MIGRATION_FILE_RE.test(`${sibRel}/${f.name}`)) { hasMig = true; break; }
        }
      } catch {}
      if (hasMig && !changedPaths.some(p => p.startsWith(`${sibRel}/`))) siblings.push(sibRel);
    }
  } catch {}
  return siblings;
}

function tokenizeDomainSegments(input: string): string[] {
  return input
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(t => t.length >= 4 && !/^\d+$/.test(t));
}

function extractDocTitleTokens(absPath: string, rawOverride?: string, indexedHeading?: string): string[] {
  const tokens: string[] = [];
  if (indexedHeading) tokens.push(...tokenizeDomainSegments(indexedHeading));
  let head = rawOverride;
  if (head === undefined) {
    try {
      const fd = openSync(absPath, "r");
      const buf = Buffer.alloc(2048);
      let n = 0;
      try { n = readSync(fd, buf, 0, 2048, 0); } finally { closeSync(fd); }
      head = buf.subarray(0, n).toString("utf8");
    } catch { return tokens; }
  }
  const lines = head.split(/\r?\n/).slice(0, 30);
  for (const line of lines) {
    const fm = /^title\s*:\s*['"]?(.+?)['"]?\s*$/i.exec(line);
    if (fm?.[1]) tokens.push(...tokenizeDomainSegments(fm[1]));
    const h = /^#{1,3}\s+(.+)$/.exec(line);
    if (h?.[1]) tokens.push(...tokenizeDomainSegments(h[1]));
  }
  return tokens;
}

function collectBoundedMarkdownCandidates(canonRoot: string, maxDocs = 200): string[] {
  const out: string[] = [];
  const queue: Array<{ dir: string; depth: number }> = [{ dir: canonRoot, depth: 0 }];
  while (queue.length > 0 && out.length < maxDocs) {
    const { dir, depth } = queue.shift()!;
    let ents;
    try { ents = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    ents.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of ents) {
      if (ent.name.startsWith(".") || SKIP_TOPIC_DOC_DIRS.has(ent.name)) continue;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        if (depth < 3) queue.push({ dir: full, depth: depth + 1 });
      } else if (ent.isFile() && /\.(?:md|mdx)$/i.test(ent.name)) {
        out.push(normRel(toDisplayRel(canonRoot, full)));
        if (out.length >= maxDocs) break;
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Main Clean-Slate Entrypoint: `computeSeamDigest`
// ---------------------------------------------------------------------------
export async function computeSeamDigest(options: SeamDigestOptions): Promise<SeamDigestResult> {
  const t0 = performance.now();
  const root = options.root;
  const source = options.source?.trim() || "uncommitted";
  const scope = options.scope?.trim() || undefined;
  const isUncommitted = source === "uncommitted";
  const includeUntracked = isUncommitted && options.includeUntracked !== false;

  const emptySeams = (elapsedMs: number): SeamDigestData => ({
    alerts: [],
    exportedSurface: [],
    parallelImplementations: [],
    compositionAndAuthTouches: { touched: [], importingTouched: [], siblingDirs: [] },
    schemaAndMigrationSeams: { migrations: [], contractTwins: [] },
    subsystemDocs: [],
    scanned: 0,
    capped: false,
    timedOut: false,
    complete: true,
    elapsedMs,
  });

  if (options.signal?.aborted) {
    const seams: SeamDigestData = { ...emptySeams(Math.round(performance.now() - t0)), timedOut: true, complete: false };
    return {
      ok: true,
      status: "warning",
      complete: false,
      source,
      ...(scope ? { scope } : {}),
      changed: [],
      seams,
      text: formatSeamDigestText({ source, scope, changed: [], seams }),
    };
  }

  // Phase 1: Git diff (name-status + streaming unified=0 hunk ranges + optional untracked list)
  const nameStatusArgs = buildGitDiffArgs(source, scope, "name-status");
  const patchArgs = buildGitDiffArgs(source, scope, "patch");
  const untrackedArgs = ["-c", "core.quotePath=false", "ls-files", "--others", "--exclude-standard", "-z", ...(scope ? ["--", scope] : [])];

  let nameStatusRaw = "";
  let changedRanges = new Map<string, LineRange[]>();
  let addedRanges = new Map<string, LineRange[]>();
  let pureAddedRanges = new Map<string, LineRange[]>();
  let deletionAnchors = new Map<string, number[]>();
  let untrackedFiles: string[] = [];
  try {
    const [nsRes, rangeRes, utRes] = await Promise.all([
      execFileP("git", nameStatusArgs, { cwd: root, encoding: "utf8", timeout: GIT_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, signal: options.signal }),
      streamChangedRangesByFile(root, patchArgs, GIT_TIMEOUT_MS * 2, options.signal),
      includeUntracked
        ? execFileP("git", untrackedArgs, { cwd: root, encoding: "utf8", timeout: GIT_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, signal: options.signal }).catch(() => ({ stdout: "" }))
        : Promise.resolve({ stdout: "" }),
    ]);
    if (!rangeRes.ok) throw new Error(rangeRes.error);
    nameStatusRaw = nsRes.stdout;
    changedRanges = rangeRes.ranges;
    addedRanges = rangeRes.addedRanges;
    pureAddedRanges = rangeRes.pureAddedRanges;
    deletionAnchors = rangeRes.deletionAnchors;
    if (includeUntracked && utRes.stdout) {
      untrackedFiles = utRes.stdout.split("\0").filter(Boolean).map(normRel).filter(p => !IGNORED_UNTRACKED_RE.test(p));
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const elapsedMs = Math.round(performance.now() - t0);
    return {
      ok: false, status: "error", complete: false, source, ...(scope ? { scope } : {}),
      changed: [], seams: { ...emptySeams(elapsedMs), complete: false },
      text: `ERROR: diff seams failed: ${msg}`, error: msg,
    };
  }

  const changedEntries = parseNameStatusZ(nameStatusRaw);
  const changedSet = new Set<string>(changedEntries.map(e => e.path));
  for (const uf of untrackedFiles) {
    if (!changedSet.has(uf)) {
      changedSet.add(uf);
      changedEntries.push({ status: "?", path: uf });
    }
  }
  const changedPaths = [...changedSet].sort();
  if (changedPaths.length === 0) {
    const seams = emptySeams(Math.round(performance.now() - t0));
    return {
      ok: true, status: "success", complete: true, source, ...(scope ? { scope } : {}),
      changed: [], seams, text: formatSeamDigestText({ source, scope, changed: [], seams }),
    };
  }

  const canonRoot = (() => { try { return canonicalExistingPath(root); } catch { return resolve(root); } })();
  const { baseRef, endRef, isStaged } = await resolveBaseAndEndRefs(root, source, options.signal);
  const changedDirsWithTests = new Set<string>();
  for (const p of changedPaths) {
    if (isTestLikePath(p)) {
      const d = dirname(p).replace(/\\/g, "/");
      changedDirsWithTests.add(d === "." ? "" : d);
    }
  }

  // Facet 0A: Inspect untracked artifacts (uncommitted only — NEVER on staged!)
  const untrackedArtifacts: SeamUntrackedArtifact[] = [];
  const untrackedArtifactPaths = new Set<string>();
  if (includeUntracked && untrackedFiles.length > 0) {
    for (const uf of untrackedFiles) {
      const art = inspectUntrackedArtifact(join(canonRoot, uf), uf);
      if (art) {
        untrackedArtifacts.push(art);
        untrackedArtifactPaths.add(uf);
      }
    }
  }

  // Phase 2: Pure-index staged snapshot loader + bounded workspace file table
  let stagedFileSet: Set<string> | undefined;
  let unstagedDirtySet: Set<string> | undefined;
  const stagedTextByRel = new Map<string, string>();
  const walkMaxFiles = Math.max(1, Math.trunc(options.maxFiles ?? DEFAULT_MAX_FILES));
  const walkMaxDirs = Math.max(1, Math.trunc(options.maxDirs ?? DEFAULT_MAX_DIRS));
  const walkDeadlineMs = Math.max(50, Math.trunc(options.deadlineMs ?? DEFAULT_WALK_DEADLINE_MS));
  let scanned = 0;
  let capped = false;
  let timedOut = false;

  const workspaceRelByCanon = new Map<string, string>();
  const workspaceCanonByRel = new Map<string, string>();
  const workspaceFilesByLang = new Map<string, string[]>();
  const allWorkspaceRels: string[] = [];

  const registerWorkspaceFile = (rel: string, canon: string) => {
    if (workspaceCanonByRel.has(rel)) return;
    workspaceCanonByRel.set(rel, canon);
    workspaceRelByCanon.set(canon, rel);
    allWorkspaceRels.push(rel);
    const ext = extname(rel).toLowerCase();
    const bucket = JS_TS_EXTS.has(ext) ? "js_ts" : ext === ".pyi" ? ".py" : ext;
    let list = workspaceFilesByLang.get(bucket);
    if (!list) { list = []; workspaceFilesByLang.set(bucket, list); }
    list.push(canon);
  };

  if (isStaged) {
    try {
      const [lsRes, dirtyRes] = await Promise.all([
        execFileP("git", ["-c", "core.quotePath=false", "ls-files", "-z"], { cwd: root, encoding: "utf8", timeout: GIT_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, signal: options.signal }),
        execFileP("git", ["-c", "core.quotePath=false", "diff", "--name-only", "--no-relative", "-z"], { cwd: root, encoding: "utf8", timeout: GIT_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, signal: options.signal }).catch(() => ({ stdout: "" })),
      ]);
      stagedFileSet = new Set(lsRes.stdout.split("\0").filter(Boolean).map(normRel));
      unstagedDirtySet = new Set(dirtyRes.stdout.split("\0").filter(Boolean).map(normRel));
    } catch {
      stagedFileSet = new Set(changedPaths);
      unstagedDirtySet = new Set(changedPaths);
    }

    // Load exact `:path` blobs in parallel chunks ONLY for staged files whose worktree differs (including unstaged deletions!)
    const dirtyStaged = [...stagedFileSet].filter(rel => unstagedDirtySet!.has(rel));
    for (let i = 0; i < dirtyStaged.length; i += 16) {
      if (options.signal?.aborted) { timedOut = true; break; }
      const batch = dirtyStaged.slice(i, i + 16);
      const loaded = await Promise.all(batch.map(async rel => ({ rel, text: await readGitBlob(root, `:${rel}`, options.signal) })));
      for (const { rel, text } of loaded) {
        if (text !== undefined) stagedTextByRel.set(rel, text);
      }
    }

    const dirsSeen = new Set<string>();
    for (const rel of stagedFileSet) {
      if (options.signal?.aborted) { timedOut = true; break; }
      const ext = extname(rel).toLowerCase();
      if (!SEAM_SCAN_EXTS.has(ext)) continue;
      dirsSeen.add(dirname(rel));
      if (scanned >= walkMaxFiles || dirsSeen.size > walkMaxDirs) { capped = true; break; }
      const abs = resolve(canonRoot, rel);
      const canon = (() => { try { return existsSync(abs) ? canonicalExistingPath(abs) : abs; } catch { return abs; } })();
      registerWorkspaceFile(rel, canon);
      scanned++;
    }
  } else {
    const walk = collectWorkspaceCodeFiles(canonRoot, walkMaxFiles, SEAM_SCAN_EXTS, {
      maxDirs: walkMaxDirs,
      deadlineMs: walkDeadlineMs,
      signal: options.signal,
    });
    scanned = walk.scanned;
    capped = walk.capped;
    timedOut = walk.timedOut;
    for (const canon of walk.files) {
      const rel = normRel(toDisplayRel(canonRoot, canon));
      if (IGNORED_UNTRACKED_RE.test(rel)) continue;
      registerWorkspaceFile(rel, canon);
    }
  }

  // Unified pure-revision file cache (strictly respects stagedFileSet/stagedTextByRel & endRef!)
  const rawCache = new Map<string, string | null>();
  const cfCache = new Map<string, string>();
  const maskedCache = new Map<string, string>();
  const nonImportLinesCache = new Map<string, string[]>();
  const jsImportsCache = new Map<string, JsImportClause[]>();
  let cacheBytes = 0;

  const getRelTextSync = (rel: string): string | undefined => {
    const clean = normRel(rel);
    if (isStaged) {
      if (!stagedFileSet?.has(clean)) return undefined;
      if (stagedTextByRel.has(clean)) return stagedTextByRel.get(clean);
      if (unstagedDirtySet?.has(clean)) return undefined; // dirty but failed/exceeded MAX_READ_BYTES
      return readDiskText(resolve(canonRoot, clean));
    }
    return readDiskText(resolve(canonRoot, clean));
  };

  const getTextByCanon = (canon: string): string | undefined => {
    const cached = rawCache.get(canon);
    if (cached !== undefined) return cached ?? undefined;
    const rel = workspaceRelByCanon.get(canon) ?? normRel(toDisplayRel(canonRoot, canon));
    const text = getRelTextSync(rel);
    if (text !== undefined && cacheBytes + text.length <= MAX_CACHE_BYTES) {
      rawCache.set(canon, text);
      cacheBytes += text.length;
    } else if (text === undefined) {
      rawCache.set(canon, null);
    }
    return text;
  };

  const getCommentFree = (canon: string): string | undefined => {
    const cached = cfCache.get(canon);
    if (cached !== undefined) return cached;
    const raw = getTextByCanon(canon);
    if (raw === undefined) return undefined;
    const cf = stripCommentsOnly(raw, extname(canon).toLowerCase());
    if (cacheBytes + cf.length <= MAX_CACHE_BYTES) { cfCache.set(canon, cf); cacheBytes += cf.length; }
    return cf;
  };

  const getMasked = (canon: string): string | undefined => {
    const cached = maskedCache.get(canon);
    if (cached !== undefined) return cached;
    const raw = getTextByCanon(canon);
    if (raw === undefined) return undefined;
    const m = blankOutStringsAndComments(raw, extname(canon).toLowerCase());
    if (cacheBytes + m.length <= MAX_CACHE_BYTES) { maskedCache.set(canon, m); cacheBytes += m.length; }
    return m;
  };

  const getNonImportLines = (canon: string): string[] => {
    const cached = nonImportLinesCache.get(canon);
    if (cached) return cached;
    const m = getMasked(canon) ?? "";
    const lines = stripImportStatementsFromMasked(m, extname(canon).toLowerCase());
    nonImportLinesCache.set(canon, lines);
    return lines;
  };

  const getJsClauses = (canon: string): JsImportClause[] => {
    const cached = jsImportsCache.get(canon);
    if (cached) return cached;
    const cf = getCommentFree(canon) ?? "";
    const parsed = parseJsImportClauses(cf);
    jsImportsCache.set(canon, parsed);
    return parsed;
  };

  const resolveRelJs = (fromDirCanon: string, specifier: string): string | undefined => {
    if (!specifier.startsWith(".")) return undefined;
    const baseAbs = resolve(fromDirCanon, specifier);
    const tryPath = (abs: string): string | undefined => {
      const rel = normRel(toDisplayRel(canonRoot, abs));
      if (isStaged) return stagedFileSet?.has(rel) ? (workspaceCanonByRel.get(rel) ?? abs) : undefined;
      if (workspaceCanonByRel.has(rel)) return workspaceCanonByRel.get(rel);
      try { return existsSync(abs) && statSync(abs).isFile() ? canonicalExistingPath(abs) : undefined; } catch { return undefined; }
    };
    const exact = tryPath(baseAbs);
    if (exact) return exact;
    const stripped = baseAbs.replace(/\.(?:m?js|cjs|jsx)$/, "");
    for (const ext of JS_RESOLVE_EXTS) {
      const hit = tryPath(`${stripped}${ext}`) ?? tryPath(`${baseAbs}${ext}`);
      if (hit) return hit;
    }
    for (const ext of JS_RESOLVE_EXTS) {
      const hit = tryPath(join(baseAbs, `index${ext}`));
      if (hit) return hit;
    }
    return undefined;
  };

  // Preload historical `endRef` blobs for changed files when diffing a commit range (e.g. `A..B`)
  const changedTextByRel = new Map<string, string>();
  if (endRef) {
    for (let i = 0; i < changedEntries.length; i += 16) {
      const batch = changedEntries.slice(i, i + 16).filter(e => e.status !== "D");
      const loaded = await Promise.all(batch.map(async e => ({ rel: e.path, text: await readGitBlob(root, `${endRef}:${e.path}`, options.signal) })));
      for (const { rel, text } of loaded) {
        if (text !== undefined) changedTextByRel.set(rel, text);
      }
    }
  }
  const getChangedText = (rel: string): string | undefined => {
    if (endRef) return changedTextByRel.get(rel);
    return getRelTextSync(rel);
  };

  // Native Rust `op: "seam_audit"` fast-path (active whenever `graph.sqlite` is warm).
  interface NativeSeamExportedSurfaceItem {
    path: string;
    symbol: string;
    matchName?: string;
    kind: string;
    line?: number;
    startLine?: number;
    endLine?: number;
    change: "added" | "modified";
    prodCallers?: number;
    testCallers?: number;
    sampleProdCallers?: string[];
    sampleTestCallers?: string[];
  }
  interface NativeSeamParallelImplementer {
    name: string;
    path: string;
    allFiles?: string[];
    line?: number;
    touched?: boolean;
    prodCallers?: number;
    testCallers?: number;
  }
  interface NativeSeamParallelGroup {
    abstraction: string;
    kind: string;
    definedIn: string;
    line?: number;
    defTouched?: boolean;
    implementers: NativeSeamParallelImplementer[];
  }
  interface NativeSeamAuditResponse {
    ready?: boolean;
    exportedSurface?: NativeSeamExportedSurfaceItem[];
    parallelImplementations?: NativeSeamParallelGroup[];
    compositionAndAuthTouches?: {
      touched?: string[];
      importingTouched?: string[];
    };
  }
  let nativeAudit: NativeSeamAuditResponse | undefined;
  const allowNativeAudit = !capped && !timedOut && !endRef
    && options.maxFiles === undefined && options.maxDirs === undefined;
  if (allowNativeAudit) {
    try {
      // Incrementally sync changed working-tree files against an already-warm `graph.sqlite`
      // when `source !== "staged"` so newly added exports never vanish against a stale snapshot.
      // If pre-sync fails or times out (and `changedPaths.length <= 48`), pass live working-tree
      // contents via `overrides` into `op: "seam_audit"` so stale SQLite is never trusted silently!
      let preSyncOk = true;
      if (!isStaged) {
        const st = await graphSyncWithPiNav({
          root: canonRoot,
          statusOnly: true,
          timeoutMs: 250,
          signal: options.signal,
        }).catch(() => undefined);
        if (st && "files" in st && typeof st.files === "number" && st.files > 0) {
          const synced = await graphSyncWithPiNav({
            root: canonRoot,
            ...(changedPaths.length > 0 && changedPaths.length <= 200 ? { paths: changedPaths } : {}),
            timeoutMs: 2_000,
            signal: options.signal,
          }).catch(() => undefined);
          const syncStatus = synced && typeof synced === "object" ? (synced as { status?: string }).status : undefined;
          if (!synced || syncStatus === "skipped_unsafe_root" || syncStatus === "capped_background_limit") {
            preSyncOk = false;
          }
        } else {
          preSyncOk = false;
        }
      }
      let auditOverrides: Record<string, string> | undefined;
      if (isStaged && stagedFileSet) {
        auditOverrides = Object.fromEntries(stagedTextByRel);
        for (const rel of changedPaths) {
          if (auditOverrides[rel] === undefined && stagedFileSet.has(rel)) {
            const txt = getRelTextSync(rel);
            if (txt !== undefined) auditOverrides[rel] = txt;
          }
        }
      } else if (!isStaged && !preSyncOk && changedPaths.length > 0 && changedPaths.length <= 48) {
        const liveOverrides: Record<string, string> = {};
        for (const rel of changedPaths) {
          const txt = getRelTextSync(rel);
          if (txt !== undefined) liveOverrides[rel] = txt;
        }
        if (Object.keys(liveOverrides).length > 0) {
          auditOverrides = liveOverrides;
        }
      }
      const data = await graphQueryWithPiNav<NativeSeamAuditResponse>({
        root: canonRoot,
        op: "seam_audit",
        changedFiles: changedEntries.map(e => ({
          path: e.path,
          status: e.status,
          ranges: (changedRanges.get(e.path) ?? []).map(r => [r.start, r.end] as [number, number]),
        })),
        ...(isStaged && stagedFileSet ? { allowedFiles: [...stagedFileSet] } : {}),
        ...(auditOverrides ? { overrides: auditOverrides } : {}),
        maxDeclsPerFile: 48,
        timeoutMs: 2_500,
        signal: options.signal,
      });
      if (data?.ready === true && Array.isArray(data.exportedSurface) && Array.isArray(data.parallelImplementations)) {
        nativeAudit = data;
      }
    } catch {}
  }

  // Unified Polyglot Reference Counter (shared by Facet 1 exportedSurface AND Facet 0B split-brain-impl!)
  const pkgNameByDir = new Map<string, string | undefined>();
  const getPkgName = (canon: string): string | undefined => {
    const dir = dirname(canon);
    if (!pkgNameByDir.has(dir)) pkgNameByDir.set(dir, readNearestPackageName(canon, canonRoot));
    return pkgNameByDir.get(dir);
  };

  /** Build per-target import matchers (supports relative, barrel 1-2 hops, package name, Python, Rust). */
  const findJsImportersOf = (targetCanon: string): Map<string, Array<{ viaClause: JsImportClause; reexportMap?: Map<string, string> | "star" }>> => {
    const result = new Map<string, Array<{ viaClause: JsImportClause; reexportMap?: Map<string, string> | "star" }>>();
    const targetPkg = getPkgName(targetCanon);
    const barrels = new Map<string, Map<string, string> | "star">();
    const jsFiles = workspaceFilesByLang.get("js_ts") ?? [];

    const record = (cand: string, item: { viaClause: JsImportClause; reexportMap?: Map<string, string> | "star" }) => {
      let arr = result.get(cand);
      if (!arr) { arr = []; result.set(cand, arr); }
      arr.push(item);
    };

    // Pass 1: direct importers & direct barrel re-exporters
    for (const cand of jsFiles) {
      if (cand === targetCanon) continue;
      for (const cl of getJsClauses(cand)) {
        const resolved = cl.specifier.startsWith(".") ? resolveRelJs(dirname(cand), cl.specifier) : undefined;
        const pkgMatch = !cl.specifier.startsWith(".") && Boolean(targetPkg && (cl.specifier === targetPkg || cl.specifier.startsWith(`${targetPkg}/`)));
        if (resolved !== targetCanon && !pkgMatch) continue;
        if (cl.isReexport) {
          if (cl.star) {
            barrels.set(cand, "star");
          } else {
            const cur = barrels.get(cand);
            const map = cur instanceof Map ? cur : new Map<string, string>();
            for (const n of cl.named) map.set(n.local, n.exported);
            if (cur !== "star") barrels.set(cand, map);
          }
        } else {
          record(cand, { viaClause: cl });
        }
      }
    }

    // Pass 2: importers of barrels (1-hop barrel chaining)
    if (barrels.size > 0) {
      for (const cand of jsFiles) {
        if (cand === targetCanon) continue;
        for (const cl of getJsClauses(cand)) {
          if (cl.isReexport) continue;
          const resolved = cl.specifier.startsWith(".") ? resolveRelJs(dirname(cand), cl.specifier) : undefined;
          if (!resolved || !barrels.has(resolved)) continue;
          record(cand, { viaClause: cl, reexportMap: barrels.get(resolved) });
        }
      }
    }
    return result;
  };

  const buildJsLocalMatchers = (
    entries: Array<{ viaClause: JsImportClause; reexportMap?: Map<string, string> | "star" }>,
    symbolName: string,
    isDefault?: boolean,
  ): RegExp[] => {
    const out: RegExp[] = [];
    for (const { viaClause: cl, reexportMap } of entries) {
      const exportedNames = new Set<string>();
      if (!reexportMap || reexportMap === "star") {
        exportedNames.add(symbolName);
      } else {
        for (const [alias, orig] of reexportMap.entries()) {
          if (orig === symbolName) exportedNames.add(alias);
        }
      }
      if (exportedNames.size === 0) continue;
      if (isDefault && cl.defaultAlias) {
        out.push(new RegExp(`(?<![.\\w$])${escapeRegExp(cl.defaultAlias)}\\b`));
      }
      for (const n of cl.named) {
        if (exportedNames.has(n.exported)) {
          out.push(new RegExp(`(?<![.\\w$])${escapeRegExp(n.local)}\\b`));
        }
      }
      if (cl.namespaceAlias) {
        for (const expName of exportedNames) {
          out.push(new RegExp(`(?<![.\\w$])${escapeRegExp(cl.namespaceAlias)}\\.${escapeRegExp(expName)}\\b`));
        }
      }
    }
    return out;
  };

  const buildPyLocalMatchers = (candCf: string, candCanon: string, targetCanon: string, sym: string): RegExp[] => {
    const targetDir = dirname(targetCanon);
    const targetStem = basename(targetCanon, extname(targetCanon));
    const targetPkgDir = basename(targetDir);
    const targetRelDots = normRel(toDisplayRel(canonRoot, targetCanon)).replace(/\.pyi?$/, "").replace(/\//g, ".");
    const targetPkgDots = targetRelDots.split(".").slice(0, -1).join(".");
    const sameDir = dirname(candCanon) === targetDir;
    const escSym = escapeRegExp(sym);
    const out: RegExp[] = [];

    for (const m of candCf.matchAll(/^\s*from\s+(\.{0,3}[A-Za-z0-9_.]*)\s+import\s+([^\n#]+)/gm)) {
      const mod = m[1]!;
      const rest = m[2]!.replace(/[()]/g, "");
      const matchesMod =
        (sameDir && (mod === `.${targetStem}` || mod === "." || mod === targetStem))
        || mod === targetRelDots
        || (targetPkgDots && mod === targetPkgDots)
        || mod === `${targetPkgDir}.${targetStem}`
        || mod.endsWith(`.${targetPkgDir}.${targetStem}`);
      if (!matchesMod) continue;
      for (const seg of rest.split(",")) {
        const nm = /^\s*([A-Za-z_][A-Za-z0-9_]*)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?\s*$/.exec(seg);
        if (!nm) continue;
        if (nm[1] === sym) out.push(new RegExp(`(?<![.\\w])${escapeRegExp(nm[2] ?? nm[1])}\\b`));
        else if (nm[1] === targetStem && (mod === "." || mod === targetPkgDots)) {
          out.push(new RegExp(`(?<![.\\w])${escapeRegExp(nm[2] ?? nm[1])}\\.${escSym}\\b`));
        }
      }
    }
    for (const m of candCf.matchAll(/^\s*import\s+([^\n#]+)/gm)) {
      for (const seg of m[1]!.split(",")) {
        const nm = /^\s*([A-Za-z0-9_.]+)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?\s*$/.exec(seg);
        if (!nm) continue;
        const mod = nm[1]!;
        if (mod === targetRelDots || mod === `${targetPkgDir}.${targetStem}` || (sameDir && mod === targetStem)) {
          const qualifier = nm[2] ?? mod;
          out.push(new RegExp(`(?<![.\\w])${escapeRegExp(qualifier)}\\.${escSym}\\b`));
        }
      }
    }
    return out;
  };

  const buildRsLocalMatchers = (candCf: string, candCanon: string, targetCanon: string, sym: string): RegExp[] => {
    const targetStem = basename(targetCanon, ".rs");
    const escStem = escapeRegExp(targetStem);
    const escSym = escapeRegExp(sym);
    const sameDir = dirname(candCanon) === dirname(targetCanon);
    const out: RegExp[] = [];

    for (const m of candCf.matchAll(/\buse\s+([^;]+);/g)) {
      const pathSpec = m[1]!.replace(/\s+/g, " ").trim();
      const mentionsMod = new RegExp(`(?:^|::)${escStem}(?:\\b|::)`).test(pathSpec);
      if (!mentionsMod) continue;
      const brace = /\{([^}]+)\}/.exec(pathSpec);
      if (brace) {
        for (const seg of brace[1]!.split(",")) {
          const nm = /^\s*([A-Za-z_][A-Za-z0-9_]*)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?\s*$/.exec(seg);
          if (nm && nm[1] === sym) out.push(new RegExp(`(?<![:\\w])${escapeRegExp(nm[2] ?? nm[1])}\\b`));
        }
      } else {
        const direct = new RegExp(`::${escStem}::${escSym}(?:\\s+as\\s+([A-Za-z_][A-Za-z0-9_]*))?$`).exec(pathSpec);
        if (direct) {
          out.push(new RegExp(`(?<![:\\w])${escapeRegExp(direct[1] ?? sym)}\\b`));
          continue;
        }
        const star = new RegExp(`::${escStem}::\\*$`).test(pathSpec);
        if (star) {
          out.push(new RegExp(`(?<![:\\w])${escSym}\\b`));
          continue;
        }
        const modOnly = new RegExp(`(?:^|::)${escStem}(?:\\s+as\\s+([A-Za-z_][A-Za-z0-9_]*))?$`).exec(pathSpec);
        if (modOnly) {
          out.push(new RegExp(`\\b${escapeRegExp(modOnly[1] ?? targetStem)}::${escSym}\\b`));
        }
      }
    }
    if (out.length === 0 && sameDir) {
      if (new RegExp(`\\b${escStem}::${escSym}\\b`).test(candCf)) {
        out.push(new RegExp(`\\b${escStem}::${escSym}\\b`));
      }
    }
    return out;
  };

  interface RefCountResult {
    prodCallers: number;
    testCallers: number;
    sampleProdCallers: string[];
    sampleTestCallers: string[];
  }

  const jsImportersMemo = new Map<string, Map<string, Array<{ viaClause: JsImportClause; reexportMap?: Map<string, string> | "star" }>>>();
  const getJsImporters = (targetCanon: string) => {
    let hit = jsImportersMemo.get(targetCanon);
    if (!hit) { hit = findJsImportersOf(targetCanon); jsImportersMemo.set(targetCanon, hit); }
    return hit;
  };

  const countRefsForNames = (params: {
    targetRel: string;
    targetCanon: string;
    names: string[];
    isMethod?: boolean;
    isDefault?: boolean;
    targetDeclSpan?: LineRange;
    excludedSpansByPath?: Map<string, LineRange[]>;
  }): RefCountResult => {
    const { targetRel, targetCanon, names, isMethod, isDefault, targetDeclSpan, excludedSpansByPath } = params;
    const ext = extname(targetRel).toLowerCase();
    const targetDir = dirname(targetCanon);
    const prodSet = new Set<string>();
    const testSet = new Set<string>();

    const recordHit = (candRel: string) => {
      if (isTestLikePath(candRel)) testSet.add(candRel);
      else prodSet.add(candRel);
    };

    if (ext === ".go") {
      const goInfo = findGoModuleInfo(targetCanon, canonRoot);
      const altNames = names.map(escapeRegExp).join("|");
      const bareRe = isMethod
        ? new RegExp(`\\.(?:${altNames})\\b`)
        : new RegExp(`(?<![.\\w$])(?:${altNames})\\b`);
      for (const cand of workspaceFilesByLang.get(".go") ?? []) {
        if (cand === targetCanon) continue;
        const candMasked = getMasked(cand);
        if (!candMasked || !names.some(n => candMasked.includes(n))) continue;
        const candRel = workspaceRelByCanon.get(cand) ?? normRel(toDisplayRel(canonRoot, cand));
        const sameDir = dirname(cand) === targetDir;
        const candCf = getCommentFree(cand) ?? "";
        let re: RegExp | undefined;
        if (goInfo && candCf.includes(`"${goInfo.pkgImportPath}"`)) {
          const imp = extractGoPackageAlias(candCf, goInfo.pkgImportPath, goInfo.pkgName);
          if (imp.kind === "none" || imp.kind === "blank") continue;
          if (isMethod) re = new RegExp(`\\.(?:${altNames})\\b`);
          else if (imp.kind === "dot") re = bareRe;
          else if (imp.alias) re = new RegExp(`(?<![.\\w$])${escapeRegExp(imp.alias)}\\.(?:${altNames})\\b`);
        } else if (sameDir) {
          re = bareRe;
        }
        if (!re) continue;
        const excluded = !isTestLikePath(candRel) && sameDir ? excludedSpansByPath?.get(candRel) : undefined;
        if (lineHitsOutsideSpans(getNonImportLines(cand), re, excluded, true)) {
          recordHit(candRel);
        }
      }
    } else if (JS_TS_EXTS.has(ext)) {
      const importers = getJsImporters(targetCanon);
      for (const [cand, clauses] of importers.entries()) {
        if (cand === targetCanon) continue;
        const matchers = isMethod
          ? names.map(n => new RegExp(`\\.${escapeRegExp(n)}\\b`))
          : names.flatMap(n => buildJsLocalMatchers(clauses, n, isDefault));
        if (matchers.length === 0) continue;
        const candRel = workspaceRelByCanon.get(cand) ?? normRel(toDisplayRel(canonRoot, cand));
        const excluded = !isTestLikePath(candRel) && dirname(cand) === targetDir ? excludedSpansByPath?.get(candRel) : undefined;
        const nonImportLines = getNonImportLines(cand);
        if (matchers.some(re => lineHitsOutsideSpans(nonImportLines, re, excluded, true))) {
          recordHit(candRel);
        }
      }
    } else if (ext === ".py" || ext === ".pyi") {
      for (const cand of workspaceFilesByLang.get(".py") ?? []) {
        if (cand === targetCanon) continue;
        const candCf = getCommentFree(cand);
        if (!candCf) continue;
        const matchers = names.flatMap(n => buildPyLocalMatchers(candCf, cand, targetCanon, n));
        if (matchers.length === 0) continue;
        const candRel = workspaceRelByCanon.get(cand) ?? normRel(toDisplayRel(canonRoot, cand));
        const nonImportLines = getNonImportLines(cand);
        if (matchers.some(re => lineHitsOutsideSpans(nonImportLines, re, undefined, true))) {
          recordHit(candRel);
        }
      }
    } else if (ext === ".rs") {
      const findRsCfgTestSpans = (raw: string): LineRange[] => {
        const spans: LineRange[] = [];
        const lines = raw.split("\n");
        for (let i = 0; i < lines.length; i++) {
          if (!/#\[\s*cfg\s*\([^)]*test[^)]*\)\s*\]/.test(lines[i]!)) continue;
          let depth = 0;
          let opened = false;
          for (let j = i; j < lines.length; j++) {
            for (const ch of lines[j]!) {
              if (ch === "{") { depth++; opened = true; }
              else if (ch === "}") { depth--; }
            }
            if (opened && depth <= 0) {
              spans.push({ start: i + 1, end: j + 1 });
              i = j;
              break;
            }
          }
        }
        return spans;
      };
      for (const cand of workspaceFilesByLang.get(".rs") ?? []) {
        const isSameFile = cand === targetCanon;
        const candCf = getCommentFree(cand);
        if (!candCf) continue;
        const matchers = isMethod
          ? names.map(n => new RegExp(`\\.${escapeRegExp(n)}\\s*\\(`))
          : isSameFile
            ? names.map(n => new RegExp(`(?<![:\\w.])${escapeRegExp(n)}\\s*\\(`))
            : names.flatMap(n => buildRsLocalMatchers(candCf, cand, targetCanon, n));
        if (matchers.length === 0) continue;
        const candRel = workspaceRelByCanon.get(cand) ?? normRel(toDisplayRel(canonRoot, cand));
        const nonImportLines = getNonImportLines(cand);
        const cfgSpans = findRsCfgTestSpans(candCf);
        const selfExclude: LineRange[] = isSameFile && targetDeclSpan ? [targetDeclSpan] : [];
        const prodExclude = [...selfExclude, ...cfgSpans];
        if (matchers.some(re => lineHitsOutsideSpans(nonImportLines, re, prodExclude.length > 0 ? prodExclude : undefined, true))) {
          recordHit(candRel);
        } else if (cfgSpans.length > 0) {
          // Check if hit occurs specifically inside #[cfg(test)] block
          const hitInTest = nonImportLines.some((line, idx) => {
            const ln = idx + 1;
            if (selfExclude.some(s => ln >= s.start && ln <= s.end)) return false;
            if (!cfgSpans.some(s => ln >= s.start && ln <= s.end)) return false;
            return matchers.some(re => re.test(line));
          });
          if (hitInTest) testSet.add(candRel);
        }
      }
    }

    const prodList = [...prodSet].sort();
    const testList = [...testSet].sort();
    return {
      prodCallers: prodList.length,
      testCallers: testList.length,
      sampleProdCallers: prodList.slice(0, 3),
      sampleTestCallers: testList.slice(0, 3),
    };
  };

  // =========================================================================
  // FACET 1: Exported Surface (Prod vs. Test Reachability)
  // =========================================================================
  let exportedSurface: SeamExportedSurfaceItem[] = [];
  const unwiredDeclSpansByPath = new Map<string, LineRange[]>();
  const entryStatusByRel = new Map<string, string>(changedEntries.map(e => [e.path, e.status]));
  const baseDeclNamesCache = new Map<string, Set<string>>();
  const getBaseDeclNames = async (relPath: string): Promise<Set<string>> => {
    const cached = baseDeclNamesCache.get(relPath);
    if (cached) return cached;
    const names = new Set<string>();
    const baseText = await readGitBlob(root, `${baseRef}:${relPath}`, options.signal);
    if (baseText !== undefined) {
      const ext = extname(relPath).toLowerCase();
      const masked = blankOutStringsAndComments(baseText, ext);
      for (const d of extractExportedDeclarations(masked, ext)) {
        names.add(d.matchName);
        names.add(d.symbol);
      }
    }
    baseDeclNamesCache.set(relPath, names);
    return names;
  };
  const classifyDeclChange = async (
    relPath: string,
    isNewFile: boolean,
    declStart: number,
    matchName: string,
    symbol: string,
  ): Promise<"added" | "modified"> => {
    if (isNewFile) return "added";
    const filePureAdded = pureAddedRanges.get(relPath) ?? [];
    if (filePureAdded.some(r => declStart >= r.start && declStart <= r.end)) return "added";
    const fileAdded = addedRanges.get(relPath) ?? [];
    if (fileAdded.some(r => declStart >= r.start && declStart <= r.end)) {
      const baseNames = await getBaseDeclNames(relPath);
      return baseNames.has(matchName) || baseNames.has(symbol) ? "modified" : "added";
    }
    return "modified";
  };

  if (nativeAudit?.exportedSurface) {
    for (const raw of nativeAudit.exportedSurface) {
      const path = normRel(String(raw.path ?? ""));
      const symbol = String(raw.symbol ?? "");
      if (!path || !symbol) continue;
      const matchName = String(raw.matchName ?? symbol.split(".").pop() ?? symbol);
      const kind = String(raw.kind ?? "function");
      const line = typeof raw.line === "number" ? raw.line : (typeof raw.startLine === "number" ? raw.startLine : 1);
      const endLine = typeof raw.endLine === "number" && raw.endLine >= line ? raw.endLine : line;
      const st = entryStatusByRel.get(path);
      const isNewFile = st === "A" || st === "?";
      if (!isNewFile) {
        const fileAdded = addedRanges.get(path) ?? [];
        const fileDelAnchors = deletionAnchors.get(path) ?? [];
        const overlapsAdded = rangesOverlap(line, endLine, fileAdded);
        const enclosesDeletion = fileDelAnchors.some(a => a >= line && a < endLine);
        if (!overlapsAdded && !enclosesDeletion) continue;
      }
      const change = await classifyDeclChange(path, isNewFile, line, matchName, symbol);
      const prodCallers = typeof raw.prodCallers === "number" ? raw.prodCallers : 0;
      const testCallers = typeof raw.testCallers === "number" ? raw.testCallers : 0;
      const isImplicit = kind === "method" && IMPLICIT_INTERFACE_METHODS.has(matchName);
      const unwiredInProd = prodCallers === 0 && !isImplicit;
      if (unwiredInProd) {
        let spans = unwiredDeclSpansByPath.get(path);
        if (!spans) { spans = []; unwiredDeclSpansByPath.set(path, spans); }
        spans.push({ start: line, end: endLine });
      }
      const normalizeSamplePaths = (list: unknown): string[] =>
        Array.isArray(list)
          ? [...new Set(list.filter((s): s is string => typeof s === "string" && s.length > 0).map(s => normRel(s.replace(/:\d+$/, ""))))]
          : [];
      const sampleProdCallers = normalizeSamplePaths(raw.sampleProdCallers);
      const sampleTestCallers = normalizeSamplePaths(raw.sampleTestCallers);
      exportedSurface.push({
        path,
        symbol,
        kind,
        line,
        change,
        prodCallers,
        testCallers,
        unwiredInProd,
        ...(isImplicit ? { implicitInterface: true } : {}),
        ...(sampleProdCallers.length > 0 ? { sampleProdCallers } : {}),
        ...(sampleTestCallers.length > 0 ? { sampleTestCallers } : {}),
      });
    }
  } else {
    const declPriority = (kind: string): number =>
      kind === "function" || kind === "fn" || kind === "def" ? 0
        : kind === "struct" || kind === "class" || kind === "interface" || kind === "type" ? 1
          : kind === "method" ? 2 : 3;

    for (const entry of changedEntries) {
      if (options.signal?.aborted) { timedOut = true; break; }
      if (entry.status === "D" || isTestLikePath(entry.path)) continue;
      const ext = extname(entry.path).toLowerCase();
      if (!CODE_EDGE_EXTS.has(ext)) continue;
      const raw = getChangedText(entry.path);
      if (!raw) continue;
      const masked = blankOutStringsAndComments(raw, ext);
      const decls = extractExportedDeclarations(masked, ext);
      const isNewFile = entry.status === "A" || entry.status === "?";
      const fileAdded = addedRanges.get(entry.path) ?? [];
      const fileDelAnchors = deletionAnchors.get(entry.path) ?? [];
      const touchedDecls = isNewFile
        ? decls
        : decls.filter(d => rangesOverlap(d.start, d.end, fileAdded) || fileDelAnchors.some(a => a >= d.start && a < d.end));
      touchedDecls.sort((a, b) => declPriority(a.kind) - declPriority(b.kind) || a.start - b.start);

      const targetCanon = workspaceCanonByRel.get(entry.path) ?? (() => {
        const abs = resolve(canonRoot, entry.path);
        try { return existsSync(abs) ? canonicalExistingPath(abs) : abs; } catch { return abs; }
      })();

      for (const decl of touchedDecls.slice(0, 48)) {
        const counts = countRefsForNames({
          targetRel: entry.path,
          targetCanon,
          names: [decl.matchName],
          isMethod: decl.kind === "method",
          isDefault: decl.isDefault,
          targetDeclSpan: { start: decl.start, end: decl.end },
        });
        const isImplicit = decl.kind === "method" && IMPLICIT_INTERFACE_METHODS.has(decl.matchName);
        const change = await classifyDeclChange(entry.path, isNewFile, decl.start, decl.matchName, decl.symbol);
        if (counts.prodCallers === 0 && !isImplicit) {
          let spans = unwiredDeclSpansByPath.get(entry.path);
          if (!spans) { spans = []; unwiredDeclSpansByPath.set(entry.path, spans); }
          spans.push({ start: decl.start, end: decl.end });
        }
        exportedSurface.push({
          path: entry.path,
          symbol: decl.symbol,
          kind: decl.kind,
          line: decl.start,
          change,
          prodCallers: counts.prodCallers,
          testCallers: counts.testCallers,
          unwiredInProd: counts.prodCallers === 0 && !isImplicit,
          ...(isImplicit ? { implicitInterface: true } : {}),
          ...(counts.sampleProdCallers.length > 0 ? { sampleProdCallers: counts.sampleProdCallers } : {}),
          ...(counts.sampleTestCallers.length > 0 ? { sampleTestCallers: counts.sampleTestCallers } : {}),
        });
      }
    }
  }

  exportedSurface.sort((a, b) => {
    const aUnwired = a.prodCallers === 0 && !a.implicitInterface ? 1 : 0;
    const bUnwired = b.prodCallers === 0 && !b.implicitInterface ? 1 : 0;
    if (aUnwired !== bUnwired) return bUnwired - aUnwired;
    if (aUnwired && bUnwired) {
      const aCall = CALLABLE_DECL_KINDS.has(a.kind) ? 1 : 0;
      const bCall = CALLABLE_DECL_KINDS.has(b.kind) ? 1 : 0;
      if (aCall !== bCall) return bCall - aCall;
      const aHasT = a.testCallers > 0 ? 1 : 0;
      const bHasT = b.testCallers > 0 ? 1 : 0;
      if (aHasT !== bHasT) return bHasT - aHasT;
      if (a.testCallers !== b.testCallers) return b.testCallers - a.testCallers;
    }
    return a.prodCallers - b.prodCallers || a.path.localeCompare(b.path) || a.line - b.line;
  });

  // =========================================================================
  // FACET 2: Parallel Implementations (2A Go Interfaces, 2B Go Embeds, 2C TS, 2D Rust Traits)
  // =========================================================================
  let parallelImplementations: SeamParallelImplementationGroup[] = [];
  const seenMatrixKeys = new Set<string>();
  const nativeImplCallers = new Map<string, { prodCallers: number; testCallers: number }>();

  if (nativeAudit?.parallelImplementations) {
    const normalizeGroupKind = (raw: string): SeamParallelImplementationGroup["kind"] =>
      raw === "go_interface" || raw === "go_embedded_struct" || raw === "ts_interface" || raw === "ts_base_class" || raw === "rust_trait"
        ? raw
        : "ts_interface";
    for (const rawGroup of nativeAudit.parallelImplementations) {
      const kind = normalizeGroupKind(String(rawGroup.kind ?? ""));
      const definedIn = normRel(String(rawGroup.definedIn ?? ""));
      const abstraction = String(rawGroup.abstraction ?? "");
      if (!abstraction || !definedIn || !Array.isArray(rawGroup.implementers)) continue;
      const key = `${kind}:${definedIn}:${abstraction}`;
      if (seenMatrixKeys.has(key)) continue;
      seenMatrixKeys.add(key);
      const impls: SeamParallelImplementationEntry[] = [];
      for (const im of rawGroup.implementers) {
        const implPath = normRel(String(im.path ?? ""));
        const implName = String(im.name ?? "");
        if (!implPath || !implName) continue;
        const allFiles = Array.isArray(im.allFiles) && im.allFiles.length > 0
          ? new Set(im.allFiles.map(f => normRel(String(f))))
          : undefined;
        const status = classifyImplStatus(implPath, changedSet, changedDirsWithTests, allFiles);
        impls.push({ name: implName, path: implPath, status });
        if (typeof im.prodCallers === "number" && typeof im.testCallers === "number") {
          nativeImplCallers.set(`${implPath}\0${implName}`, {
            prodCallers: im.prodCallers,
            testCallers: im.testCallers,
          });
        }
      }
      if (impls.length === 0) continue;
      impls.sort((a, b) => a.path.localeCompare(b.path) || a.name.localeCompare(b.name));
      parallelImplementations.push({
        abstraction,
        kind,
        ...(kind === "go_interface" ? { matchKind: "heuristic_method_set" as const } : {}),
        definedIn,
        implementers: impls,
      });
    }
  } else {
    // 2A & 2B: Go interfaces + Go embedded base structs (pure-index aware!)
    const goFiles = (workspaceFilesByLang.get(".go") ?? []).filter(f => {
      const rel = workspaceRelByCanon.get(f) ?? normRel(toDisplayRel(canonRoot, f));
      return !isTestLikePath(rel) && !GENERATED_TWIN_RE.test(rel);
    });
    const hasChangedGo = changedPaths.some(p => p.endsWith(".go") && !isTestLikePath(p));

    if (hasChangedGo && goFiles.length > 0) {
      const goIfaces: Array<{ name: string; methods: string[]; methodArities: Record<string, number | undefined>; fileRel: string }> = [];
      const structMethods = new Map<string, { structName: string; fileRel: string; allFiles: Set<string>; methods: Map<string, number | undefined> }>();
      const goStructs = new Map<string, { name: string; fileCanon: string; fileRel: string; dir: string; pkgInfo: ReturnType<typeof findGoModuleInfo> }>();
      const recvRe = /^\s*func\s*\(\s*(?:[A-Za-z_]\w*\s+)?\*?([A-Za-z_]\w*)(?:\[[^\]]+\])?\s*\)\s*([A-Z][A-Za-z0-9_]*)\s*\(/;

      for (const gf of goFiles) {
        if (options.signal?.aborted) { timedOut = true; break; }
        const gfRel = workspaceRelByCanon.get(gf) ?? normRel(toDisplayRel(canonRoot, gf));
        const masked = getMasked(gf);
        if (!masked) continue;
        for (const iface of extractGoInterfaces(masked)) {
          if (iface.methods.length === 1 && GENERIC_STDLIB_GO_METHODS.has(iface.methods[0]!) && !changedSet.has(gfRel)) continue;
          goIfaces.push({ name: iface.name, methods: iface.methods, methodArities: iface.methodArities ?? {}, fileRel: gfRel });
        }
        const lines = masked.split("\n");
        const dir = dirname(gf);
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i]!;
          const rm = recvRe.exec(line);
          if (rm) {
            const key = `${dir}\0${rm[1]!}`;
            let entry = structMethods.get(key);
            if (!entry) {
              entry = { structName: rm[1]!, fileRel: gfRel, allFiles: new Set([gfRel]), methods: new Map() };
              structMethods.set(key, entry);
            } else {
              entry.allFiles.add(gfRel);
            }
            const openParen = line.indexOf("(", rm.index + rm[0].length - 1);
            entry.methods.set(rm[2]!, openParen >= 0 ? extractGoParamArityFromLines(lines, i, openParen) : undefined);
            continue;
          }
          const sm = /^\s*type\s+([A-Z][A-Za-z0-9_]*)\s+struct\s*\{/.exec(line);
          if (sm) {
            goStructs.set(`${dir}\0${sm[1]!}`, {
              name: sm[1]!,
              fileCanon: gf,
              fileRel: gfRel,
              dir,
              pkgInfo: findGoModuleInfo(gf, canonRoot),
            });
          }
        }
      }

      // 2A: Match Go structs against Go interfaces (with arity parity!)
      for (const iface of goIfaces) {
        const impls: SeamParallelImplementationEntry[] = [];
        for (const st of structMethods.values()) {
          const satisfies = iface.methods.every(m => {
            if (!st.methods.has(m)) return false;
            const reqArity = iface.methodArities[m];
            const implArity = st.methods.get(m);
            return reqArity === undefined || implArity === undefined || reqArity === implArity;
          });
          if (!satisfies) continue;
          impls.push({
            name: st.structName,
            path: st.fileRel,
            status: classifyImplStatus(st.fileRel, changedSet, changedDirsWithTests, st.allFiles),
          });
        }
        const defTouched = changedSet.has(iface.fileRel);
        const anyImplModified = impls.some(im => im.status !== "untouched");
        if ((defTouched && impls.length >= 1) || (anyImplModified && impls.length >= 2)) {
          const key = `go_interface:${iface.fileRel}:${iface.name}`;
          if (seenMatrixKeys.has(key)) continue;
          seenMatrixKeys.add(key);
          impls.sort((a, b) => a.path.localeCompare(b.path) || a.name.localeCompare(b.name));
          parallelImplementations.push({
            abstraction: iface.name,
            kind: "go_interface",
            matchKind: "heuristic_method_set",
            definedIn: iface.fileRel,
            implementers: impls,
          });
        }
      }

      // 2B: Go embedded base structs (pure-index aware: scans all `goFiles` in-memory!)
      const embeddersByBase = new Map<string, SeamParallelImplementationEntry[]>();
      for (const gf of goFiles) {
        const gfRel = workspaceRelByCanon.get(gf) ?? normRel(toDisplayRel(canonRoot, gf));
        const masked = getMasked(gf);
        const cf = getCommentFree(gf) ?? "";
        if (!masked) continue;
        const lines = masked.split("\n");
        const candDir = dirname(gf);
        for (let i = 0; i < lines.length; i++) {
          const sm = /^\s*type\s+([A-Za-z_][A-Za-z0-9_]*)\s+struct\s*\{/.exec(lines[i]!);
          if (!sm) continue;
          const childName = sm[1]!;
          const endLine = findDeclEndLine(lines, i, ".go");
          const bodyItems: string[] = [];
          if (endLine === i + 1) {
            const open = lines[i]!.indexOf("{");
            const close = lines[i]!.lastIndexOf("}");
            if (open >= 0 && close > open) {
              for (const seg of lines[i]!.slice(open + 1, close).split(";")) bodyItems.push(seg);
            }
          } else {
            for (let j = i + 1; j < endLine - 1; j++) bodyItems.push(lines[j]!);
          }
          for (const fieldRow of bodyItems) {
            const emb = /^\s*\*?(?:([A-Za-z_][A-Za-z0-9_]*)\.)?([A-Z][A-Za-z0-9_]*)\s*(?:`[^`]*`)?\s*$/.exec(fieldRow);
            if (!emb) continue;
            const qual = emb[1];
            const baseName = emb[2]!;
            for (const [baseKey, baseInfo] of goStructs.entries()) {
              if (baseInfo.name !== baseName) continue;
              if (baseInfo.fileCanon === gf && childName === baseName) continue;
              let matched = false;
              if (!qual && baseInfo.dir === candDir) {
                matched = true;
              } else if (qual && baseInfo.pkgInfo && cf.includes(`"${baseInfo.pkgInfo.pkgImportPath}"`)) {
                const imp = extractGoPackageAlias(cf, baseInfo.pkgInfo.pkgImportPath, baseInfo.pkgInfo.pkgName);
                matched = imp.kind === "alias" && imp.alias === qual;
              } else if (!qual && baseInfo.pkgInfo && cf.includes(`"${baseInfo.pkgInfo.pkgImportPath}"`)) {
                const imp = extractGoPackageAlias(cf, baseInfo.pkgInfo.pkgImportPath, baseInfo.pkgInfo.pkgName);
                matched = imp.kind === "dot";
              }
              if (matched) {
                let list = embeddersByBase.get(baseKey);
                if (!list) { list = []; embeddersByBase.set(baseKey, list); }
                if (!list.some(e => e.name === childName && e.path === gfRel)) {
                  const childMethods = structMethods.get(`${candDir}\0${childName}`);
                  list.push({
                    name: childName,
                    path: gfRel,
                    status: classifyImplStatus(gfRel, changedSet, changedDirsWithTests, childMethods?.allFiles),
                  });
                }
              }
            }
          }
        }
      }
      const changedGoDirs = new Set(changedPaths.filter(p => p.endsWith(".go") && !isTestLikePath(p)).map(p => dirname(p).replace(/\\/g, "/")));
      for (const [baseKey, impls] of embeddersByBase.entries()) {
        if (impls.length === 0) continue;
        const baseInfo = goStructs.get(baseKey)!;
        const baseMethods = structMethods.get(baseKey);
        const baseDirRel = dirname(baseInfo.fileRel).replace(/\\/g, "/");
        const baseTouched = changedSet.has(baseInfo.fileRel)
          || changedGoDirs.has(baseDirRel)
          || Boolean(baseMethods && [...baseMethods.allFiles].some(f => changedSet.has(f)));
        const anyEmbedderMod = impls.some(im => im.status !== "untouched");
        if (!baseTouched && !anyEmbedderMod) continue;
        const pkgPrefix = baseInfo.pkgInfo?.pkgName ?? basename(baseInfo.dir);
        const abstraction = pkgPrefix ? `${pkgPrefix}.${baseInfo.name}` : baseInfo.name;
        const key = `go_embedded_struct:${baseInfo.fileRel}:${abstraction}`;
        if (seenMatrixKeys.has(key)) continue;
        seenMatrixKeys.add(key);
        impls.sort((a, b) => a.path.localeCompare(b.path) || a.name.localeCompare(b.name));
        parallelImplementations.push({
          abstraction,
          kind: "go_embedded_struct",
          definedIn: baseInfo.fileRel,
          implementers: impls,
        });
      }
    }

    // 2C: TS/JS Interfaces & Base Classes (module/package-scoped!)
    const jsFiles = (workspaceFilesByLang.get("js_ts") ?? []).filter(f => {
      const rel = workspaceRelByCanon.get(f) ?? normRel(toDisplayRel(canonRoot, f));
      return !isTestLikePath(rel) && !GENERATED_TWIN_RE.test(rel);
    });
    const hasChangedJs = changedPaths.some(p => JS_TS_EXTS.has(extname(p).toLowerCase()) && !isTestLikePath(p));

    if (hasChangedJs && jsFiles.length > 0) {
      interface TsAbstractionDef { name: string; kind: "ts_interface" | "ts_base_class"; fileCanon: string; fileRel: string; pkgScope: string; pkgName?: string }
      const declByFileAndName = new Map<string, TsAbstractionDef>();
      const declsByName = new Map<string, TsAbstractionDef[]>();
      const classDecls: Array<{ clsName: string; fileCanon: string; fileRel: string; pkgScope: string; targets: string[] }> = [];

      for (const jf of jsFiles) {
        const jfRel = workspaceRelByCanon.get(jf) ?? normRel(toDisplayRel(canonRoot, jf));
        const masked = getMasked(jf);
        if (!masked) continue;
        const pkgScope = detectNearestPackageRoot(jf, canonRoot);
        const pkgName = getPkgName(jf);
        for (const m of masked.matchAll(/^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(interface|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm)) {
          const def: TsAbstractionDef = {
            name: m[2]!,
            kind: m[1] === "interface" ? "ts_interface" : "ts_base_class",
            fileCanon: jf,
            fileRel: jfRel,
            pkgScope,
            pkgName,
          };
          declByFileAndName.set(`${jf}\0${def.name}`, def);
          let arr = declsByName.get(def.name);
          if (!arr) { arr = []; declsByName.set(def.name, arr); }
          arr.push(def);
        }
        for (const m of masked.matchAll(/^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:<[^>]+>)?\s+([^{;\n]+)/gm)) {
          const clsName = m[1]!;
          const heritage = m[2]!;
          const targets: string[] = [];
          const extM = /\bextends\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(heritage);
          if (extM?.[1]) targets.push(extM[1]);
          const impM = /\bimplements\s+([A-Za-z0-9_$,\s<>]+)/.exec(heritage);
          if (impM?.[1]) {
            for (const part of impM[1].replace(/<[^>]*>/g, "").split(",")) {
              const t = part.trim().split(/\s+/)[0];
              if (t && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(t)) targets.push(t);
            }
          }
          if (targets.length > 0) classDecls.push({ clsName, fileCanon: jf, fileRel: jfRel, pkgScope, targets });
        }
      }

      const implByScopedKey = new Map<string, { abstraction: string; def?: TsAbstractionDef; impls: Array<{ name: string; path: string }> }>();
      for (const item of classDecls) {
        const clauses = getJsClauses(item.fileCanon);
        for (const t of item.targets) {
          let resolvedDef = declByFileAndName.get(`${item.fileCanon}\0${t}`);
          if (!resolvedDef) {
            for (const cl of clauses) {
              const namedHit = cl.named.find(n => n.local === t);
              const expName = namedHit?.exported ?? (cl.defaultAlias === t ? t : undefined);
              if (!expName) continue;
              if (cl.specifier.startsWith(".")) {
                const resCanon = resolveRelJs(dirname(item.fileCanon), cl.specifier);
                if (resCanon) {
                  resolvedDef = declByFileAndName.get(`${resCanon}\0${expName}`);
                  if (!resolvedDef) {
                    for (const bcl of getJsClauses(resCanon)) {
                      if (!bcl.isReexport || !bcl.specifier.startsWith(".")) continue;
                      const bCanon = resolveRelJs(dirname(resCanon), bcl.specifier);
                      if (bCanon) {
                        const hit = declByFileAndName.get(`${bCanon}\0${expName}`);
                        if (hit) { resolvedDef = hit; break; }
                      }
                    }
                  }
                }
              } else {
                resolvedDef = (declsByName.get(expName) ?? []).find(d => d.pkgName && (cl.specifier === d.pkgName || cl.specifier.startsWith(`${d.pkgName}/`)));
              }
              if (resolvedDef) break;
            }
          }
          if (!resolvedDef) {
            const samePkg = (declsByName.get(t) ?? []).filter(d => d.pkgScope === item.pkgScope);
            if (samePkg.length === 1) resolvedDef = samePkg[0];
          }
          const absName = resolvedDef?.name ?? t;
          const gKey = resolvedDef ? `${resolvedDef.fileCanon}\0${resolvedDef.name}` : `${item.pkgScope}\0${t}`;
          let bucket = implByScopedKey.get(gKey);
          if (!bucket) { bucket = { abstraction: absName, def: resolvedDef, impls: [] }; implByScopedKey.set(gKey, bucket); }
          bucket.impls.push({ name: item.clsName, path: item.fileRel });
        }
      }

      for (const { abstraction, def, impls: rawImpls } of implByScopedKey.values()) {
        const impls: SeamParallelImplementationEntry[] = rawImpls.map(im => ({
          name: im.name,
          path: im.path,
          status: classifyImplStatus(im.path, changedSet, changedDirsWithTests),
        }));
        const defTouched = Boolean(def && changedSet.has(def.fileRel));
        const anyMod = impls.some(im => im.status !== "untouched");
        if ((defTouched && impls.length >= 1) || (anyMod && impls.length >= 2)) {
          const kind = def?.kind ?? "ts_interface";
          const definedIn = def?.fileRel ?? impls[0]!.path;
          const key = `${kind}:${definedIn}:${abstraction}`;
          if (seenMatrixKeys.has(key)) continue;
          seenMatrixKeys.add(key);
          impls.sort((a, b) => a.path.localeCompare(b.path) || a.name.localeCompare(b.name));
          parallelImplementations.push({ abstraction, kind, definedIn, implementers: impls });
        }
      }
    }
  }

  const isAsym = (g: SeamParallelImplementationGroup): boolean =>
    g.implementers.some(im => im.status !== "untouched") && g.implementers.some(im => im.status === "untouched");
  parallelImplementations.sort((a, b) => {
    const da = (isAsym(b) ? 1 : 0) - (isAsym(a) ? 1 : 0);
    if (da !== 0) return da;
    const de = (b.kind === "go_embedded_struct" ? 1 : 0) - (a.kind === "go_embedded_struct" ? 1 : 0);
    if (de !== 0) return de;
    const dt = (changedSet.has(b.definedIn) ? 1 : 0) - (changedSet.has(a.definedIn) ? 1 : 0);
    if (dt !== 0) return dt;
    return a.implementers.length - b.implementers.length
      || a.abstraction.localeCompare(b.abstraction)
      || a.definedIn.localeCompare(b.definedIn);
  });

  // =========================================================================
  // FACET 3: Composition, Router & Auth/Middleware Touches (3A + 3B)
  // =========================================================================
  const touchedComposition: string[] = [];
  const importingTouchedSet = new Set<string>();
  const compositionDirs = new Set<string>();

  for (const p of changedPaths) {
    if (isTestLikePath(p)) continue;
    if (COMPOSITION_AUTH_RE.test(p)) {
      touchedComposition.push(p);
      compositionDirs.add(dirname(p).replace(/\\/g, "/"));
    }
  }

  const nativeImportingTouched = nativeAudit?.compositionAndAuthTouches?.importingTouched;
  if (Array.isArray(nativeImportingTouched)) {
    for (const f of nativeImportingTouched) {
      const rel = normRel(f);
      if (!changedSet.has(rel) && !isTestLikePath(rel) && COMPOSITION_AUTH_RE.test(rel)) importingTouchedSet.add(rel);
    }
  } else {
    // Check Go package import paths + JS/TS relative/barrel imports targeting changed files
    const changedGoImportPaths = new Set<string>();
    for (const p of changedPaths) {
      if (isTestLikePath(p) || !p.endsWith(".go")) continue;
      const canon = workspaceCanonByRel.get(p) ?? resolve(canonRoot, p);
      const goInfo = findGoModuleInfo(canon, canonRoot);
      if (goInfo?.pkgImportPath) changedGoImportPaths.add(goInfo.pkgImportPath);
    }
    if (changedGoImportPaths.size > 0) {
      for (const gf of workspaceFilesByLang.get(".go") ?? []) {
        const rel = workspaceRelByCanon.get(gf) ?? normRel(toDisplayRel(canonRoot, gf));
        if (changedSet.has(rel) || isTestLikePath(rel) || !COMPOSITION_AUTH_RE.test(rel)) continue;
        const cf = getCommentFree(gf) ?? "";
        for (const pkgPath of changedGoImportPaths) {
          if (cf.includes(`"${pkgPath}"`)) { importingTouchedSet.add(rel); break; }
        }
      }
    }
    for (const p of changedPaths) {
      if (isTestLikePath(p) || !JS_TS_EXTS.has(extname(p).toLowerCase())) continue;
      const canon = workspaceCanonByRel.get(p);
      if (!canon) continue;
      for (const cand of getJsImporters(canon).keys()) {
        const rel = workspaceRelByCanon.get(cand) ?? normRel(toDisplayRel(canonRoot, cand));
        if (!changedSet.has(rel) && !isTestLikePath(rel) && COMPOSITION_AUTH_RE.test(rel)) {
          importingTouchedSet.add(rel);
        }
      }
    }
  }
  const importingTouchedComposition = [...importingTouchedSet].sort();

  const siblingDirs: SeamCompositionSiblingDir[] = [];
  for (const dirRel of [...compositionDirs].sort()) {
    const dirNorm = dirRel === "." ? "" : dirRel;
    const touchedInDir: string[] = [];
    const untouchedInDir: string[] = [];
    if (isStaged && stagedFileSet) {
      for (const rel of [...stagedFileSet].sort()) {
        const d = dirname(rel).replace(/\\/g, "/");
        if ((d === "." ? "" : d) !== dirNorm) continue;
        if (!CODE_EDGE_EXTS.has(extname(rel).toLowerCase()) || isTestLikePath(rel)) continue;
        if (changedSet.has(rel)) touchedInDir.push(rel);
        else if (untouchedInDir.length < 12) untouchedInDir.push(rel);
      }
    } else {
      const absDir = dirNorm ? join(canonRoot, dirNorm) : canonRoot;
      try {
        for (const ent of readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          if (!ent.isFile() || !CODE_EDGE_EXTS.has(extname(ent.name).toLowerCase())) continue;
          const rel = dirNorm ? `${dirNorm}/${ent.name}` : ent.name;
          if (isTestLikePath(rel)) continue;
          if (changedSet.has(rel)) touchedInDir.push(rel);
          else if (untouchedInDir.length < 12) untouchedInDir.push(rel);
        }
      } catch {}
    }
    if (touchedInDir.length > 0 && untouchedInDir.length > 0) {
      siblingDirs.push({ dir: dirNorm || ".", touched: touchedInDir, untouched: untouchedInDir });
    }
  }

  // Facet 3B: Referenced untouched imported config/schema siblings (hunk ±3 window)
  const referencedConfigSiblings: SeamReferencedConfigSibling[] = [];
  const seenConfigSib = new Set<string>();
  for (const compRel of touchedComposition) {
    const raw = getChangedText(compRel);
    if (!raw) continue;
    const ext = extname(compRel).toLowerCase();
    const lines = raw.split("\n");
    const ranges = changedRanges.get(compRel);
    const windowLines: string[] = [];
    if (ranges && ranges.length > 0) {
      const seenLine = new Set<number>();
      for (const r of ranges) {
        for (let ln = Math.max(1, r.start - 3); ln <= Math.min(lines.length, r.end + 3); ln++) {
          if (!seenLine.has(ln)) { seenLine.add(ln); windowLines.push(lines[ln - 1]!); }
        }
      }
    } else {
      windowLines.push(...lines.slice(0, 400));
    }
    const windowText = windowLines.join("\n");
    const compCanon = workspaceCanonByRel.get(compRel) ?? resolve(canonRoot, compRel);

    if (ext === ".go") {
      const goInfo = findGoModuleInfo(compCanon, canonRoot);
      if (!goInfo) continue;
      const cf = stripCommentsOnly(raw, ".go");
      const importedDirs: string[] = [];
      const importedAliases = new Set<string>();
      for (const m of cf.matchAll(/(?:([A-Za-z_][A-Za-z0-9_]*)\s+)?"([^"]+)"/g)) {
        const pkg = m[2]!;
        const defaultAlias = basename(pkg);
        importedAliases.add(m[1] ?? defaultAlias);
        if (pkg.startsWith(`${goInfo.modulePath}/`)) {
          const sub = pkg.slice(goInfo.modulePath.length + 1);
          importedDirs.push(resolve(goInfo.modDir, sub));
        }
      }
      for (const m of windowText.matchAll(/\b([a-z][A-Za-z0-9_]*)\.([A-Z][A-Za-z0-9_]{2,})\b/g)) {
        const ident = m[1]!;
        const field = m[2]!;
        if (importedAliases.has(ident) || GENERIC_CONFIG_FIELD_NAMES.has(field)) continue;
        const fieldLower = field.toLowerCase();
        const structRe = new RegExp(`^\\s*type\\s+${escapeRegExp(field)}(?:Config|Options|Settings)?\\s+struct\\b`, "m");
        for (const impDir of importedDirs) {
          for (const gf of workspaceFilesByLang.get(".go") ?? []) {
            if (dirname(gf) !== impDir) continue;
            const rel = workspaceRelByCanon.get(gf) ?? normRel(toDisplayRel(canonRoot, gf));
            if (changedSet.has(rel) || isTestLikePath(rel) || seenConfigSib.has(rel)) continue;
            const stem = basename(rel, ".go").toLowerCase();
            if (stem === fieldLower || structRe.test(getMasked(gf) ?? "")) {
              seenConfigSib.add(rel);
              referencedConfigSiblings.push({ file: rel, accessedVia: `${ident}.${field}`, from: compRel });
            }
          }
        }
      }
    } else if (JS_TS_EXTS.has(ext)) {
      const impDirs = new Set<string>();
      for (const cl of getJsClauses(compCanon)) {
        const resolved = cl.specifier.startsWith(".") ? resolveRelJs(dirname(compCanon), cl.specifier) : undefined;
        if (resolved) impDirs.add(dirname(resolved));
      }
      for (const m of windowText.matchAll(/\b(cfg|config|conf|opts|options|settings)\.([A-Za-z_][A-Za-z0-9_]{2,})\b/g)) {
        const fieldLower = m[2]!.toLowerCase();
        if (/^(?:get|set|has|map|forEach|keys|values|entries|toString|valueOf|length)$/.test(m[2]!)) continue;
        for (const impDir of impDirs) {
          for (const jf of workspaceFilesByLang.get("js_ts") ?? []) {
            if (dirname(jf) !== impDir) continue;
            const rel = workspaceRelByCanon.get(jf) ?? normRel(toDisplayRel(canonRoot, jf));
            if (changedSet.has(rel) || isTestLikePath(rel) || seenConfigSib.has(rel)) continue;
            if (basename(rel, extname(rel)).toLowerCase() === fieldLower) {
              seenConfigSib.add(rel);
              referencedConfigSiblings.push({ file: rel, accessedVia: `${m[1]!}.${m[2]!}`, from: compRel });
            }
          }
        }
      }
    }
  }
  referencedConfigSiblings.sort((a, b) => a.file.localeCompare(b.file));
  if (referencedConfigSiblings.length > 8) referencedConfigSiblings.length = 8;

  // =========================================================================
  // FACET 4: Schema & Migration Seams (Migrations + Contract Twins)
  // =========================================================================
  const migrations: SeamMigrationEntry[] = [];
  for (const entry of changedEntries) {
    if (entry.status === "D" || !MIGRATION_FILE_RE.test(entry.path)) continue;
    const untouchedSiblingDirs = findUntouchedSiblingMigrationDirs(canonRoot, entry.path, changedPaths, stagedFileSet);
    let status: "modified_committed" | "added_new" = "added_new";
    let commitsInRange: number | undefined;
    if (entry.status === "A" || entry.status === "?") {
      if (entry.status === "A" && source.includes("..")) {
        const c = await countCommitsInRangeForPath(root, source, entry.path, options.signal);
        if (c >= 2) { status = "modified_committed"; commitsInRange = c; }
      }
    } else {
      const existed = await gitObjectExistsAtRef(root, baseRef, entry.path, options.signal);
      status = existed ? "modified_committed" : "added_new";
    }
    migrations.push({
      path: entry.path,
      status,
      ...(commitsInRange !== undefined ? { commitsInRange } : {}),
      ...(untouchedSiblingDirs.length > 0 ? { untouchedSiblingDirs } : {}),
    });
  }

  const contractTwins: SeamContractTwinGroup[] = [];
  const candidateRelList = isStaged && stagedFileSet ? [...stagedFileSet] : allWorkspaceRels;
  const stripContractStem = (p: string): string =>
    basename(p).replace(/(?:_grpc\.pb\.go|\.pb\.go|\.pb\.ts|\.gen\.ts|\.gen\.go|\.proto)$/i, "");

  for (const p of changedPaths) {
    if (!CONTRACT_SCHEMA_RE.test(p) && !GENERATED_TWIN_RE.test(p)) continue;
    const twins: Array<{ path: string; status: "touched" | "untouched" }> = [];
    const seenTwin = new Set<string>([p]);
    const isOpenApi = /(?:^|\/)(?:openapi|swagger)\.(?:ya?ml|json)$/i.test(p);
    const stem = stripContractStem(p).toLowerCase();
    const srcBase = basename(p);

    for (const cand of candidateRelList) {
      if (seenTwin.has(cand)) continue;
      let match = false;
      if (isOpenApi) {
        const ext = extname(cand).toLowerCase();
        if ((JS_TS_EXTS.has(ext) || ext === ".go") && /(?:openapi|swagger|api[-_]?client|schema\.gen|types\.gen)/i.test(basename(cand))) {
          match = true;
        }
      } else {
        if ((CONTRACT_SCHEMA_RE.test(cand) || GENERATED_TWIN_RE.test(cand)) && stripContractStem(cand).toLowerCase() === stem) {
          match = true;
        } else if (p.endsWith(".proto") && GENERATED_TWIN_RE.test(cand)) {
          const head = (getRelTextSync(cand) ?? "").slice(0, 600);
          if (head.includes(srcBase)) match = true;
        }
      }
      if (match) {
        seenTwin.add(cand);
        twins.push({ path: cand, status: changedSet.has(cand) ? "touched" : "untouched" });
      }
    }
    if (twins.length > 0) {
      twins.sort((a, b) => a.path.localeCompare(b.path));
      contractTwins.push({ source: p, twins });
    }
  }

  // =========================================================================
  // FACET 5: Subsystem Docs (5A Ancestor Walk + 5B Topic-Matched Living Docs)
  // =========================================================================
  const subsystemDocs: SeamSubsystemDocEntry[] = [];
  const seenDocRel = new Set<string>();
  const uniqueChangedDirs = [...new Set(changedPaths.map(p => dirname(p).replace(/\\/g, "/")))].sort();

  for (const startDir of uniqueChangedDirs) {
    let cur = startDir === "." ? "" : startDir;
    for (let step = 0; step < 8; step++) {
      const isRoot = cur === "";
      if (isStaged && stagedFileSet) {
        for (const rel of stagedFileSet) {
          const d = dirname(rel).replace(/\\/g, "/");
          if ((d === "." ? "" : d) !== cur) continue;
          const lower = basename(rel).toLowerCase();
          if (lower === "architecture.md" || lower === "development.md" || (!isRoot && lower === "readme.md")) {
            if (!seenDocRel.has(rel)) {
              seenDocRel.add(rel);
              subsystemDocs.push({ path: rel, status: changedSet.has(rel) ? "updated" : "untouched", forDir: cur || "." });
            }
          }
        }
      } else {
        const absDir = isRoot ? canonRoot : join(canonRoot, cur);
        try {
          for (const ent of readdirSync(absDir, { withFileTypes: true })) {
            if (!ent.isFile()) continue;
            const lower = ent.name.toLowerCase();
            if (lower === "architecture.md" || lower === "development.md" || (!isRoot && lower === "readme.md")) {
              const rel = isRoot ? ent.name : `${cur}/${ent.name}`;
              if (!seenDocRel.has(rel)) {
                seenDocRel.add(rel);
                subsystemDocs.push({ path: rel, status: changedSet.has(rel) ? "updated" : "untouched", forDir: cur || "." });
              }
            }
          }
        } catch {}
      }
      if (isRoot) break;
      const next = dirname(cur).replace(/\\/g, "/");
      cur = next === "." ? "" : next;
    }
  }

  // 5B: Topic-matched living docs (pure Git index when staged!)
  if (!timedOut) {
    const repoSelfTokens = new Set<string>(tokenizeDomainSegments(basename(canonRoot)));
    const goMod = readDiskText(join(canonRoot, "go.mod"));
    if (goMod) {
      const gm = /^module\s+(\S+)/m.exec(goMod);
      if (gm?.[1]) for (const t of tokenizeDomainSegments(gm[1])) repoSelfTokens.add(t);
    }
    const rootPkg = readDiskText(join(canonRoot, "package.json"));
    if (rootPkg) {
      try {
        const parsed = JSON.parse(rootPkg);
        if (typeof parsed?.name === "string") for (const t of tokenizeDomainSegments(parsed.name)) repoSelfTokens.add(t);
      } catch {}
    }

    const domainTokens = new Set<string>();
    for (const entry of changedEntries) {
      if ((entry.status !== "A" && entry.status !== "?") || isTestLikePath(entry.path) || untrackedArtifactPaths.has(entry.path)) continue;
      for (const tok of tokenizeDomainSegments(entry.path)) {
        if (!repoSelfTokens.has(tok) && !GENERIC_DOC_TOPIC_TOKENS.has(tok)) domainTokens.add(tok);
      }
      if (CODE_EDGE_EXTS.has(extname(entry.path).toLowerCase())) {
        const raw = getChangedText(entry.path);
        if (raw) {
          const top30 = raw.split("\n").slice(0, 30).join("\n");
          for (const m of top30.matchAll(/\b([A-Z][A-Za-z0-9]{4,})\b/g)) {
            for (const tok of tokenizeDomainSegments(m[1]!)) {
              if (!repoSelfTokens.has(tok) && !GENERIC_DOC_TOPIC_TOKENS.has(tok)) domainTokens.add(tok);
            }
          }
        }
      }
    }

    if (domainTokens.size > 0) {
      const mdIndex = isStaged ? undefined : getMarkdownDocIndex(canonRoot, canonRoot);
      const indexedByRel = new Map<string, string | undefined>();
      const mdCandidates = new Set<string>();
      if (isStaged && stagedFileSet) {
        for (const rel of stagedFileSet) {
          if (/\.(?:md|mdx)$/i.test(rel)) {
            mdCandidates.add(rel);
            if (mdCandidates.size >= 300) break;
          }
        }
      } else {
        if (mdIndex) {
          for (const doc of mdIndex.values()) {
            const rel = normRel(doc.relFromRoot);
            mdCandidates.add(rel);
            indexedByRel.set(rel, doc.headings[0]?.text);
          }
        }
        for (const rel of collectBoundedMarkdownCandidates(canonRoot, 200)) mdCandidates.add(rel);
      }

      const scored: Array<{ rel: string; token: string; score: number; depth: number }> = [];
      for (const docRel of mdCandidates) {
        if (seenDocRel.has(docRel) || changedSet.has(docRel)) continue;
        const baseLower = basename(docRel).toLowerCase();
        if (SKIP_TOPIC_DOC_BASENAMES.has(baseLower) || (baseLower === "readme.md" && !docRel.includes("/"))) continue;
        const pathTok = tokenizeDomainSegments(docRel).find(t => domainTokens.has(t));
        if (pathTok) {
          scored.push({ rel: docRel, token: pathTok, score: 2, depth: docRel.split("/").length });
          continue;
        }
        const rawOverride = isStaged ? getRelTextSync(docRel) : undefined;
        if (isStaged && rawOverride === undefined) continue;
        const titleTok = extractDocTitleTokens(join(canonRoot, docRel), rawOverride, indexedByRel.get(docRel))
          .find(t => domainTokens.has(t));
        if (titleTok) {
          scored.push({ rel: docRel, token: titleTok, score: 1, depth: docRel.split("/").length });
        }
      }
      scored.sort((a, b) => b.score - a.score || a.depth - b.depth || a.rel.localeCompare(b.rel));
      for (const hit of scored.slice(0, 4)) {
        seenDocRel.add(hit.rel);
        subsystemDocs.push({ path: hit.rel, status: "untouched", forDir: `topic:${hit.token}` });
      }
    }
  }
  subsystemDocs.sort((a, b) => a.path.localeCompare(b.path));

  // =========================================================================
  // Completeness Guard & FACET 0 High-Signal Seam Alerts (0A, 0B, 0C)
  // =========================================================================
  const complete = !capped && !timedOut;
  if (!complete) {
    for (const item of exportedSurface) item.unwiredInProd = false;
  }

  const alerts: SeamAlert[] = [];

  // 0A. Untracked binary / executable / large artifacts
  for (const art of untrackedArtifacts) {
    alerts.push({
      kind: "untracked-artifact",
      severity: "blocker",
      message: `[untracked-artifact] ${art.path} (${art.sizeLabel} binary/untracked artifact in working tree — remove or .gitignore before finishing)`,
      paths: [art.path],
    });
  }

  // 0B. Split-Brain Implementation Alerts (reusing unified `countRefsForNames`!)
  if (complete && parallelImplementations.length > 0) {
    const implCallerCache = new Map<string, { prodCallers: number; testCallers: number }>(nativeImplCallers);
    const getImplCallers = (implName: string, implPath: string): { prodCallers: number; testCallers: number } => {
      const cacheKey = `${implPath}\0${implName}`;
      const cached = implCallerCache.get(cacheKey);
      if (cached) return cached;
      const ext = extname(implPath).toLowerCase();
      const targetCanon = workspaceCanonByRel.get(implPath) ?? (() => {
        const abs = resolve(canonRoot, implPath);
        try { return existsSync(abs) ? canonicalExistingPath(abs) : abs; } catch { return abs; }
      })();
      const names = ext === ".go"
        ? [implName, `New${implName}`]
        : JS_TS_EXTS.has(ext)
          ? [implName, `create${implName}`]
          : [implName];
      const counts = countRefsForNames({
        targetRel: implPath,
        targetCanon,
        names,
        excludedSpansByPath: unwiredDeclSpansByPath,
      });
      const res = { prodCallers: counts.prodCallers, testCallers: counts.testCallers };
      implCallerCache.set(cacheKey, res);
      return res;
    };

    const splitBrainByPair = new Map<string, {
      ifaces: string[];
      prodImpl: string;
      prodPath: string;
      testImpl: SeamParallelImplementationEntry;
      testCallers: number;
    }>();

    for (const group of parallelImplementations) {
      if (group.implementers.length < 2) continue;
      if (!group.implementers.some(im => im.status !== "untouched")) continue;
      const stats = group.implementers.map(im => ({ entry: im, ...getImplCallers(im.name, im.path) }));
      const prodWired = stats.filter(s => s.prodCallers > 0);
      const testOnlyTouched = stats.filter(s => s.entry.status !== "untouched" && s.prodCallers === 0 && s.testCallers > 0);
      if (prodWired.length === 0 || testOnlyTouched.length === 0) continue;
      const primaryProd = prodWired.find(s => s.entry.status !== "untouched") ?? prodWired[0]!;
      for (const testOnly of testOnlyTouched) {
        const pairKey = `${primaryProd.entry.name}@${primaryProd.entry.path}=>${testOnly.entry.name}@${testOnly.entry.path}`;
        const existing = splitBrainByPair.get(pairKey);
        if (existing) {
          if (!existing.ifaces.includes(group.abstraction)) existing.ifaces.push(group.abstraction);
        } else {
          splitBrainByPair.set(pairKey, {
            ifaces: [group.abstraction],
            prodImpl: primaryProd.entry.name,
            prodPath: primaryProd.entry.path,
            testImpl: testOnly.entry,
            testCallers: testOnly.testCallers,
          });
        }
      }
    }

    for (const sb of splitBrainByPair.values()) {
      const ifaceLabel = sb.ifaces.length === 1 ? sb.ifaces[0]! : `${sb.ifaces[0]!} (+${sb.ifaces.length - 1} interfaces)`;
      alerts.push({
        kind: "split-brain-impl",
        severity: "blocker",
        message: `[split-brain-impl] ${ifaceLabel}: ${sb.prodImpl} is wired in prod while ${sb.testImpl.name} is only referenced in tests (prodCallers=0, testCallers=${sb.testCallers}) — verify tests cover the production implementation.`,
        paths: [...new Set([sb.prodPath, sb.testImpl.path])],
      });
    }
  }


  // 0D. Self-Falsifying Architectural Promises (config + zero-FP built-in layering rules)
  const promisesRes = await evaluateArchitecturalPromises({
    root: canonRoot,
    ...(isStaged && stagedFileSet ? { allowedFiles: stagedFileSet, fileContents: stagedTextByRel } : {}),
    signal: options.signal,
  }).catch(() => undefined);
  if (promisesRes) {
    for (const v of promisesRes.violations) {
      alerts.push({
        kind: "promise-violation",
        severity: "blocker",
        message: `[promise-violation] ${v.promiseId}: ${v.from}:${v.line} imports ${v.to} — ${v.rationale}`,
        paths: [v.from, v.to],
      });
    }
    for (const vp of promisesRes.vacuousPromises) {
      alerts.push({
        kind: "vacuous-promise",
        severity: "warning",
        message: `${VACUOUS_PROMISE_BADGE} ${vp.id}: ${vp.vacuityReason ?? "failed synthetic 1-edge falsification"}`,
      });
    }
  }

  // 0F. Fused Closeout Dead Local Symbols (fast static scan on modified prod code files)
  if (!options.signal?.aborted) {
    const deadLocalFiles = changedEntries
      .filter(e => e.status !== "D" && !isTestLikePath(e.path) && CODE_EDGE_EXTS.has(extname(e.path).toLowerCase()))
      .slice(0, 12);
    const deadAlerts: SeamAlert[] = [];
    for (const entry of deadLocalFiles) {
      const dead = detectDeadLocalSymbols(canonRoot, [entry.path]);
      for (const d of dead.slice(0, 2)) {
        deadAlerts.push({
          kind: "dead-local-symbol",
          severity: "warning",
          message: `[dead-local-symbol] ${d.path}:${d.line} (${d.kind} \`${d.symbol}\`) — unused local declaration`,
          paths: [d.path],
        });
        if (deadAlerts.length >= 4) break;
      }
      if (deadAlerts.length >= 4) break;
    }
    alerts.push(...deadAlerts);
  }

  // 0G. Fused Test Slop Audit on touched test files (fast static check, <=20ms)
  const changedTestPaths = changedEntries
    .filter(e => e.status !== "D" && isTestLikePath(e.path))
    .map(e => e.path)
    .slice(0, 8);
  if (changedTestPaths.length > 0 && !options.signal?.aborted) {
    try {
      const audit = auditTestFiles(canonRoot, changedTestPaths);
      for (const f of (audit.findings ?? []).filter(x => x.severity === "error").slice(0, 3)) {
        alerts.push({
          kind: "test-audit",
          severity: "warning",
          message: `[test-audit] ${f.path}:${f.line} (${f.rule}): ${f.message}`,
          paths: [f.path],
        });
      }
    } catch {}
  }

  const changedProdCodePaths = changedEntries
    .filter(e => e.status !== "D" && !isTestLikePath(e.path) && CODE_EDGE_EXTS.has(extname(e.path).toLowerCase()))
    .map(e => e.path);

  // 0H. Auto Deterministic `verify.claims` on edited `.md` files (catches dead paths / broken `#anchors`, 0 LLM calls!)
  const changedMdEntries = changedEntries
    .filter(e => e.status !== "D" && /\.(?:md|mdx)$/i.test(e.path))
    .slice(0, 6);
  if (changedMdEntries.length > 0 && !options.signal?.aborted) {
    const mdClaims: Array<{ file: string; claim: string }> = [];
    for (const entry of changedMdEntries) {
      const raw = getChangedText(entry.path);
      if (!raw) continue;
      const lines = raw.split("\n");
      const ranges = changedRanges.get(entry.path) ?? [];
      const targetLines = ranges.length > 0
        ? ranges.flatMap(r => lines.slice(Math.max(0, r.start - 1), Math.min(lines.length, r.end)))
        : lines.slice(0, 120);
      for (const ln of targetLines) {
        const trimmed = ln.trim();
        if (!trimmed || trimmed.startsWith("```")) continue;
        // Extract lines containing backticked workspace paths or markdown links with anchors
        if (/`(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+\.[A-Za-z0-9]+(?:#[A-Za-z0-9_-]+)?`|\]\([^)]+\.md(?:#[^)]+)?\)/.test(trimmed)) {
          mdClaims.push({ file: entry.path, claim: trimmed.slice(0, 240) });
          if (mdClaims.length >= 12) break;
        }
      }
      if (mdClaims.length >= 12) break;
    }
    if (mdClaims.length > 0) {
      try {
        const verified = await runVerifyClaims(
          {
            cwd: canonRoot,
            claims: mdClaims.map(c => c.claim),
            s1Ground: async () => ({ status: "unverified", confidence: 0, reason: "deterministic_only" }),
            signal: options.signal,
          },
          { cwd: canonRoot },
        );
        let brokenCount = 0;
        for (let i = 0; i < verified.results.length; i++) {
          const r = verified.results[i]!;
          if (r.status !== "contradicted") continue;
          const srcFile = mdClaims[i]?.file ?? changedMdEntries[0]!.path;
          const failedChecks = r.deterministicChecks.filter(c => !c.ok).slice(0, 2);
          const reason = failedChecks.map(c => c.detail).join("; ") || r.notes[0] || "broken reference";
          alerts.push({
            kind: "doc-claim-broken",
            severity: "warning",
            message: `[doc-claim-broken] ${srcFile}: ${reason}`,
            paths: [srcFile],
          });
          if (++brokenCount >= 3) break;
        }
      } catch {}
    }
  }

  // 0I. 3-Tier Dead Rule/Config Reachability (Wave I2 — catches unreferenced rules & early-return guarded readers)
  let ruleConfigFindings: RuleConfigFinding[] = [];
  if (source === "uncommitted" && !options.signal?.aborted) {
    try {
      const nonDeletedRel = changedEntries.filter(e => e.status !== "D").map(e => e.path);
      ruleConfigFindings = auditRuleConfigReachability(canonRoot, nonDeletedRel);
      for (const f of ruleConfigFindings.slice(0, 6)) {
        alerts.push({
          kind: f.kind,
          severity: f.severity,
          message: f.message,
          paths: f.paths,
        });
      }
    } catch {}
  }
  // 0I-b. Orphan Added UPPER_SNAKE_CASE Env/Config Key Check (docker-compose*.yml, .env*, *.toml, *.yaml)
  if (!options.signal?.aborted) {
    try {
      const configInputs = changedEntries
        .filter(e => e.status !== "D")
        .map(e => ({
          path: e.path,
          status: e.status,
          addedRanges: addedRanges.get(e.path),
          ...(isStaged && stagedTextByRel.has(e.path) ? { content: stagedTextByRel.get(e.path) } : {}),
        }));
      const orphanKeys = auditOrphanAddedConfigKeys(canonRoot, configInputs);
      for (const f of orphanKeys.slice(0, 8)) {
        alerts.push({
          kind: f.kind,
          severity: f.severity,
          message: f.message,
          paths: f.paths,
        });
      }
    } catch {}
  }

  // 0J. Ambient `[STATE MAP]` Shared-State Matrix (Zone 4A — auto-attaches ONLY from comment-stripped changed hunks touching real non-manifest state)
  const stateMaps: StateMapResult[] = [];
  if (source === "uncommitted" && changedProdCodePaths.length > 0 && !options.signal?.aborted) {
    const IGNORED_STATE_EXACT = new Set([
      "package.json", "package-lock.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "pnpm-workspace.yml",
      "yarn.lock", "cargo.toml", "cargo.lock", "go.mod", "go.sum", "pyproject.toml", "poetry.lock", "uv.lock",
      "tsconfig.json", "jsconfig.json", "manifest.json", "deno.json", "deno.jsonc", "turbo.json", "nx.json",
      "biome.json", "biome.jsonc", ".eslintrc", ".prettierrc",
    ]);
    const IGNORED_STATE_RES = [
      /^bun\.lock\w*$/i,
      /^tsconfig(?:\.[^.]+)?\.json$/i,
      /^\.eslintrc(?:\.[^.]+)*$/i,
      /^\.prettierrc(?:\.[^.]+)*$/i,
      /^biome\.jsonc?$/i,
    ];
    const isIgnoredStateResource = (name: string): boolean => {
      const low = name.toLowerCase();
      return IGNORED_STATE_EXACT.has(low) || IGNORED_STATE_RES.some(re => re.test(low));
    };
    const entryStatusByPath = new Map(changedEntries.map(e => [e.path, e.status]));
    const candidateToFiles = new Map<string, Set<string>>();
    const addCandidate = (resName: string, prodRel: string) => {
      if (!resName || isIgnoredStateResource(resName)) return;
      let filesSet = candidateToFiles.get(resName);
      if (!filesSet) {
        if (candidateToFiles.size >= 4) return;
        filesSet = new Set<string>();
        candidateToFiles.set(resName, filesSet);
      }
      filesSet.add(prodRel);
    };

    const resRe = /['"`][^'"`\n]*?([A-Za-z0-9._-]+\.(?:db|sqlite3?|json|lock|ya?ml|toml|mod|sum))['"`]/gi;
    const stateBindRe = /^\s*(?:(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]{1,40})|((?:this|self)\.[A-Za-z_$][A-Za-z0-9_$]{1,40}))\s*=(?![=>])/;
    const blankStrings = (s: string) => s.replace(/`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, '""');

    for (const prodRel of changedProdCodePaths.slice(0, 10)) {
      const raw = getChangedText(prodRel);
      if (!raw) continue;
      const ext = extname(prodRel).toLowerCase();
      const stripped = stripCommentsPreserveLines(raw, ext);
      const strippedLines = stripped.split("\n");
      const status = entryStatusByPath.get(prodRel);
      const isNewFile = status === "A" || status === "?";
      const ranges = isNewFile ? [{ start: 1, end: strippedLines.length }] : (addedRanges.get(prodRel) ?? []);
      if (ranges.length === 0) continue;

      const hunkLines: string[] = [];
      for (const r of ranges) {
        const sIdx = Math.max(0, r.start - 1);
        const eIdx = Math.min(strippedLines.length, r.end);
        for (let idx = sIdx; idx < eIdx; idx++) hunkLines.push(strippedLines[idx]!);
      }
      const hunkText = hunkLines.join("\n");
      if (!hunkText.trim()) continue;

      // 1. Direct resource literals inside comment-stripped changed hunks
      for (const m of hunkText.matchAll(resRe)) {
        const resName = m[1]?.trim();
        if (resName) addCandidate(resName, prodRel);
      }

      // 2. Bound resource aliases (e.g. `const db = new DatabaseSync("index.db")` / `this.filePath = join(dir, "cm-store.json")`) used inside changed hunks
      const hunkCodeOnly = blankStrings(hunkText);
      for (const sl of strippedLines) {
        const bm = stateBindRe.exec(sl);
        const aliasTok = bm?.[1] ?? bm?.[2];
        if (!aliasTok) continue;
        for (const m of sl.matchAll(resRe)) {
          const resName = m[1]?.trim();
          if (!resName || isIgnoredStateResource(resName)) continue;
          const escAlias = aliasTok.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          if (new RegExp(`(?<![A-Za-z0-9_$])${escAlias}(?![A-Za-z0-9_$])`).test(hunkCodeOnly)) {
            addCandidate(resName, prodRel);
          }
        }
      }
      if (candidateToFiles.size >= 4) break;
    }

    for (const [resName, triggerFiles] of [...candidateToFiles.entries()].slice(0, 3)) {
      if (options.signal?.aborted) break;
      try {
        const sm = await buildStateMap(resName, { cwd: canonRoot, signal: options.signal });
        if (!sm.ok) continue;
        const distinctWriterFiles = new Set(sm.writers.filter(w => !w.isTest).map(w => w.path));
        const distinctReaderFiles = new Set(sm.readers.filter(r => !r.isTest).map(r => r.path));
        const currentFileTouchesResource = [...triggerFiles].some(f => distinctWriterFiles.has(f) || distinctReaderFiles.has(f));
        if (!currentFileTouchesResource) continue;
        if (distinctWriterFiles.size >= 2) {
          stateMaps.push(sm);
          alerts.push({
            kind: "shared-state-writers",
            severity: "warning",
            message: `[STATE MAP] ${resName} has ${distinctWriterFiles.size} cross-file writers (${[...distinctWriterFiles].slice(0, 3).join(", ")})${sm.risks.length ? ` — ${sm.risks[0]}` : ""}`,
            paths: [...distinctWriterFiles].slice(0, 5),
          });
        }
      } catch {}
    }
  }

  // 0K. `<3ms` Diff-Deleted Residual-Clone Radar (Stage 2A)
  if (changedProdCodePaths.length > 0 && !options.signal?.aborted) {
    try {
      const clones = detectIncompleteExtractions({
        root: canonRoot,
        source,
        scope,
        changedPaths: new Set(changedPaths),
        budgetMs: 5,
      });
      for (const finding of clones.slice(0, 4)) {
        alerts.push({
          kind: "incomplete-extraction",
          severity: "warning",
          message: finding.message,
          paths: [finding.file, ...finding.clones.map(c => c.path)].slice(0, 6),
        });
      }
    } catch {}
  }

  // 0L. Polyglot Contested-Boundary Physics (tramp-data forwarding + upstream counterevidence,
  //     post-await unguarded sinks, competing state/timer authority, cross-feature barrel cones)
  let contestedBoundaries: ContestedBoundariesDiffReport | undefined;
  if (changedProdCodePaths.length > 0 && !options.signal?.aborted) {
    try {
      const orderedBoundaryPaths = [...changedProdCodePaths].sort((a, b) => {
        const aNew = (entryStatusByRel.get(a) ?? "M") === "A" ? 0 : 1;
        const bNew = (entryStatusByRel.get(b) ?? "M") === "A" ? 0 : 1;
        return aNew - bNew || a.localeCompare(b);
      });
      const boundaryInputs = orderedBoundaryPaths
        .slice(0, 160)
        .map((rel) => ({
          path: rel,
          status: entryStatusByRel.get(rel) ?? "M",
          content: getChangedText(rel) ?? "",
          addedRanges: addedRanges.get(rel),
        }))
        .filter((f) => f.content.length > 0);
      const cb = auditContestedBoundariesOnDiff({
        root: canonRoot,
        totalCandidateFiles: changedProdCodePaths.length,
        files: boundaryInputs,
      });
      const hasAny =
        cb.trampData.length > 0
        || cb.postAwaitSinks.length > 0
        || cb.competingAuthority.length > 0
        || cb.barrelConeWarnings.length > 0;
      if (hasAny) {
        contestedBoundaries = cb;
        for (const td of cb.trampData.slice(0, 3)) {
          const counterNote = td.upstreamCounterevidence.length > 0
            ? ` (counterevidence: ${td.upstreamCounterevidence.join("; ")} — do not blindly move owner down without preserving upstream consumer)`
            : "";
          alerts.push({
            kind: "tramp-data-forwarding",
            severity: "warning",
            message: `[tramp-data-forwarding] ${td.path}:${td.line} (\`${td.symbol}\`): forwards ${td.forwardedUntouched.length}/${td.totalParams} params untouched (${Math.round(td.forwardingRatio * 100)}%${td.hookBagParams > 0 ? `, ${td.hookBagParams} hook-return bags` : ""})${counterNote}`,
            paths: [td.path],
          });
        }
        for (const sink of cb.postAwaitSinks.slice(0, 3)) {
          alerts.push({
            kind: "post-await-unguarded-sink",
            severity: "warning",
            message: `[post-await-unguarded-sink] ${sink.path}:${sink.sinkLine} (\`${sink.symbol}\`, await @ L${sink.awaitLine}): mutates state/dispatches after suspension without epoch/abort guard — \`${sink.sinkPreview}\``,
            paths: [sink.path],
          });
        }
        for (const ca of cb.competingAuthority.slice(0, 2)) {
          alerts.push({
            kind: "competing-state-authority",
            severity: "warning",
            message: `[competing-state-authority] ${ca.path}: ${ca.stateSlots} local useStates + manual AbortController/generation alongside store/sync (${ca.importedStoreOrSync.join(", ")}) — check whether state authority is duplicated`,
            paths: [ca.path],
          });
        }
        for (const bw of cb.barrelConeWarnings.slice(0, 2)) {
          alerts.push({
            kind: "entrypoint-cone-growth",
            severity: "warning",
            message: `[entrypoint-cone-growth] ${bw.path}:${bw.line}: ${bw.detail}`,
            paths: [bw.path],
          });
        }
      }
    } catch {}
  }

  const seams: SeamDigestData = {
    alerts,
    ...(untrackedArtifacts.length > 0 ? { untrackedArtifacts } : {}),
    exportedSurface: exportedSurface.slice(0, 40),
    parallelImplementations,
    compositionAndAuthTouches: {
      touched: touchedComposition,
      importingTouched: importingTouchedComposition,
      siblingDirs,
      ...(referencedConfigSiblings.length > 0 ? { referencedConfigSiblings } : {}),
    },
    schemaAndMigrationSeams: { migrations, contractTwins },
    subsystemDocs,
    ...(promisesRes && (promisesRes.activePromises.length > 0 || promisesRes.skippedBuiltin) ? { promises: promisesRes } : {}),
    ...(ruleConfigFindings.length > 0 ? { ruleConfigFindings } : {}),
    ...(stateMaps.length > 0 ? { stateMaps } : {}),
    ...(contestedBoundaries ? { contestedBoundaries } : {}),
    scanned,
    capped,
    timedOut,
    complete,
    elapsedMs: Math.round(performance.now() - t0),
  };

  const text = formatSeamDigestText({ source, scope, changed: changedPaths, seams });
  return {
    ok: true,
    status: complete ? "success" : "warning",
    complete,
    source,
    ...(scope ? { scope } : {}),
    changed: changedPaths,
    ...(untrackedFiles.length > 0 ? { untrackedFiles } : {}),
    seams,
    text,
  };
}

export function formatSeamDigestText(input: {
  source: string;
  scope?: string;
  changed: string[];
  seams: SeamDigestData;
}): string {
  const { source, scope, changed, seams } = input;
  const isComplete = seams.complete !== false;
  const coverageLabel = isComplete ? "coverage=complete" : `coverage=partial(scanned=${seams.scanned})`;
  const lines: string[] = [
    `[diff:seams] source=${source}${scope ? ` scope=${scope}` : ""} · ${changed.length} changed file(s) · ${coverageLabel} (${seams.elapsedMs}ms)`,
  ];

  if (changed.length === 0) {
    lines.push("No changed files detected.");
    return lines.join("\n");
  }

  if (seams.alerts && seams.alerts.length > 0) {
    lines.push("");
    lines.push(`0. High-Signal Seam Alerts (${seams.alerts.length}):`);
    for (const alert of seams.alerts) lines.push(`  - ${alert.message}`);
  }

  lines.push("");
  lines.push(`1. Exported Surface (${seams.exportedSurface.length} touched):`);
  if (seams.exportedSurface.length === 0) {
    lines.push("  - none");
  } else {
    for (const item of seams.exportedSurface.slice(0, 20)) {
      lines.push(`  - ${item.path}:${item.line} ${item.symbol} (${item.change} ${item.kind}) · prodCallers=${item.prodCallers} · testCallers=${item.testCallers}`);
    }
    if (seams.exportedSurface.length > 20) lines.push(`  … (+${seams.exportedSurface.length - 20} more)`);
  }

  lines.push("");
  lines.push(`2. Parallel Implementations (${seams.parallelImplementations.length} matrix group(s)):`);
  if (seams.parallelImplementations.length === 0) {
    lines.push("  - none");
  } else {
    for (const group of seams.parallelImplementations.slice(0, 12)) {
      const matchMeta = group.matchKind ? `, ${group.matchKind}` : "";
      lines.push(`  - ${group.abstraction} (${group.kind}${matchMeta}, defined in ${group.definedIn}):`);
      for (const impl of group.implementers) lines.push(`      · ${impl.name} (${impl.path}) [${impl.status}]`);
    }
    if (seams.parallelImplementations.length > 12) lines.push(`  … (+${seams.parallelImplementations.length - 12} more matrix group(s))`);
  }

  lines.push("");
  const comp = seams.compositionAndAuthTouches;
  lines.push(`3. Composition & Auth Seams (touched=${comp.touched.length}, importingTouched=${comp.importingTouched.length}):`);
  if (comp.touched.length === 0 && comp.importingTouched.length === 0 && (!comp.referencedConfigSiblings || comp.referencedConfigSiblings.length === 0)) {
    lines.push("  - none");
  } else {
    if (comp.touched.length > 0) lines.push(`  - touched: ${comp.touched.join(", ")}`);
    if (comp.importingTouched.length > 0) lines.push(`  - importing touched packages: ${comp.importingTouched.join(", ")}`);
    if (comp.referencedConfigSiblings && comp.referencedConfigSiblings.length > 0) {
      const refs = comp.referencedConfigSiblings.map(r => `${r.file} (via ${r.accessedVia} in ${r.from})`);
      lines.push(`  - referenced untouched config/schema siblings: ${refs.join(", ")}`);
    }
    for (const sd of comp.siblingDirs) {
      const untouchedLabel = sd.untouched.length > 0 ? sd.untouched.join(", ") : "none";
      const touchedLabel = sd.touched.length > 0 ? sd.touched.join(", ") : "none";
      lines.push(`  - dir ${sd.dir}: touched=[${touchedLabel}] · untouched=[${untouchedLabel}]`);
    }
  }

  lines.push("");
  const sm = seams.schemaAndMigrationSeams;
  lines.push(`4. Schema & Migration Seams (migrations=${sm.migrations.length}, contractTwins=${sm.contractTwins.length}):`);
  if (sm.migrations.length === 0 && sm.contractTwins.length === 0) {
    lines.push("  - none");
  } else {
    for (const mig of sm.migrations) {
      const note = mig.status === "modified_committed"
        ? mig.commitsInRange && mig.commitsInRange >= 2
          ? ` [COMMITTED MIGRATION MODIFIED IN PLACE across ${mig.commitsInRange} commits]`
          : " [COMMITTED MIGRATION MODIFIED IN PLACE]"
        : "";
      const sibNote = mig.untouchedSiblingDirs && mig.untouchedSiblingDirs.length > 0
        ? ` · untouched sibling dirs: ${mig.untouchedSiblingDirs.join(", ")}`
        : "";
      lines.push(`  - migration: ${mig.path} (${mig.status})${note}${sibNote}`);
    }
    for (const group of sm.contractTwins) {
      const twinList = group.twins.map(t => `${t.path} [${t.status}]`).join(", ");
      lines.push(`  - contract ${group.source} → ${twinList}`);
    }
  }

  lines.push("");
  lines.push(`5. Subsystem Docs (${seams.subsystemDocs.length}):`);
  if (seams.subsystemDocs.length === 0) {
    lines.push("  - none");
  } else {
    for (const doc of seams.subsystemDocs) lines.push(`  - ${doc.path} [${doc.status}] (for ${doc.forDir})`);
  }

  if (seams.promises && seams.promises.activePromises.length > 0) {
    const p = seams.promises;
    lines.push("");
    lines.push(`6. Architectural Promises (${p.activePromises.length} active, ${p.violations.length} violation(s), ${p.vacuousPromises.length} vacuous):`);
    for (const rule of p.activePromises) {
      if (rule.vacuous) {
        lines.push(`  - ${VACUOUS_PROMISE_BADGE} ${rule.id}: ${rule.vacuityReason ?? "synthetic 1-edge probe missed"}`);
      } else {
        const state = rule.violationCount === 0 ? "PASS (non-vacuous)" : `VIOLATED (${rule.violationCount})`;
        lines.push(`  - ${rule.id} [${state}] (${rule.forbidImportFrom} -/-> ${rule.toPattern})`);
      }
    }
    for (const v of p.violations.slice(0, 10)) {
      lines.push(`      · ${v.from}:${v.line} -> ${v.to} (${v.promiseId}: ${v.rationale})`);
    }
  }

  if (seams.stateMaps && seams.stateMaps.length > 0) {
    for (const sm of seams.stateMaps) {
      lines.push("");
      lines.push(sm.text);
    }
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Piece 100x-3: One-Time 3-Trigger Diff Attack-Surface Receipt
// (<=3 lines total, 0 bytes on 99% of ordinary code edits, deduped by digest)
// ---------------------------------------------------------------------------

export type AttackSurfaceTriggerKind =
  | "cli_launcher"
  | "broad_catch_before_write"
  | "manifest_deps_lockfile";

export interface AttackSurfaceFileInput {
  path: string;
  content: string;
  changedRanges?: Array<[number, number]>;
  contentHash?: string;
  beforeContent?: string;
}

export interface DiffAttackSurfaceReceipt {
  triggers: AttackSurfaceTriggerKind[];
  lines: string[];
  text: string;
  digest: string;
}

const ATTACK_SURFACE_LINES: Record<AttackSurfaceTriggerKind, string> = {
  cli_launcher:
    "[Attack surface — CLI/shell launcher: probe in /tmp with (1) piped non-TTY stdin (</dev/null guard), (2) noisy .zshrc stdout banner before env -0, (3) 2-hop symlinked $0, (4) GUI vs user PATH order]",
  broad_catch_before_write:
    "[Attack surface — broad catch before state write: verify non-ENOENT errors (EACCES/SyntaxError/EMFILE) rethrow rather than wiping existing file state with empty fallback]",
  manifest_deps_lockfile:
    "[Attack surface — manifest dependencies changed without root package-lock.json: sync lockfile & run npm run test:installation]",
};

const CLI_LAUNCHER_PATH_RE = /(?:^|\/)bin\/[^/]+$|\.(?:sh|bash|zsh|ksh|fish|command)$/i;
const CLI_LAUNCHER_SHEBANG_RE = /^#!\s*\/(?:usr\/bin\/env\s+)?(?:ba|z|k|da)?sh\b/m;
const CLI_LAUNCHER_HUNK_RE = /(?:(?:^|[\s"'`])-[a-zA-Z]*[il][a-zA-Z]*(?:\s|$|["'`])|\benv\s+-0\b|\bPATH=|\bBASH_SOURCE\b|\$0\b|\bexec\s+)/m;
const STATE_WRITE_CALL_RE = /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|renameSync|rename|truncateSync|truncate|cpSync)\s*\(/;
const JS_FS_IMPORT_RE = /(?:\bfrom\s*['"](?:node:)?fs(?:\/promises)?['"]|\brequire\s*\(\s*['"](?:node:)?fs(?:\/promises)?['"]\s*\)|\bimport\s*\(\s*['"](?:node:)?fs(?:\/promises)?['"]\s*\))/;
const PY_STATE_WRITE_CALL_RE = /\b(?:write_text|write_bytes|replace|rename|truncate)\s*\(/;
const PY_OPEN_WRITE_RE = /\bopen\s*\([^)]*['"][wa+]/;
const CATCH_EMPTY_RETURN_RE = /\breturn\s*(?:\{[^;]*\}|\[\s*\]|new\s+(?:Map|Set)(?:<[^>()]*>)?\s*\()/;
const MANIFEST_DEP_KEY_RE = /"(dependencies|devDependencies|peerDependencies|optionalDependencies|workspaces)"\s*:/;
const MANIFEST_PKG_PATH_RE = /^(?:package\.json|(?:extensions|packages)\/[^/]+\/package\.json)$/;

const emittedAttackSurfaceDigests = new Set<string>();
const MAX_EMITTED_ATTACK_SURFACE_DIGESTS = 256;

export function clearAttackSurfaceReceiptCache(): void {
  emittedAttackSurfaceDigests.clear();
}

// ---------------------------------------------------------------------------
// `<3ms` Diff-Deleted Residual-Clone Radar (Stage 2A)
// ---------------------------------------------------------------------------

export interface IncompleteExtractionFinding {
  file: string;
  line: number;
  literals: string[];
  extractedSymbol: string;
  clones: Array<{ path: string; line: number }>;
  message: string;
  elapsedMs: number;
}

const EXTRACT_SKIP_IDENTS = new Set([
  "if", "else", "for", "while", "switch", "case", "break", "continue", "return", "throw",
  "try", "catch", "finally", "const", "let", "var", "function", "async", "await", "new",
  "typeof", "instanceof", "void", "delete", "in", "of", "true", "false", "null", "undefined",
  "this", "super", "class", "extends", "import", "export", "from", "default", "as", "type",
  "interface", "enum", "def", "fn", "pub", "mut", "match", "not", "and", "or", "is", "None",
  "True", "False", "self", "cls", "has", "get", "set", "includes", "some", "every", "filter",
  "map", "keys", "values", "entries", "length", "size", "trim", "toLowerCase", "toUpperCase",
  "String", "Number", "Boolean", "Array", "Object", "Set", "Map", "RegExp", "Error",
]);

function extractDomainLiteralsFromLine(line: string): string[] {
  const trimmed = line.trim();
  if (!trimmed || /^(?:import|export\s+(?:type\s+)?(?:\*|\{[^}]*\})\s+from|from\s+\S+\s+import|use\s+|package\s+|#|\/\/)/.test(trimmed)) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (val: string) => {
    if (!seen.has(val)) {
      seen.add(val);
      out.push(val);
    }
  };
  // Quoted domain string literals (2..48 chars, no path separators or multi-word prose)
  const strRe = /(['"`])([^'"`\\\r\n]{2,48})\1/g;
  for (const m of trimmed.matchAll(strRe)) {
    const val = m[2]!.trim();
    if (!val || val.includes("/") || val.includes("\\") || val.includes("://") || /\s{2,}/.test(val)) continue;
    if ((val.match(/\s/g)?.length ?? 0) > 1) continue;
    push(val);
  }
  // Domain numeric constants in guard/comparison expressions (exclude trivial 0/1)
  if (/(?:===|!==|==|!=|<=|>=|\bin\b|\bcase\b|\.includes\(|\.has\()/.test(trimmed)) {
    const noStrings = trimmed.replace(/(['"`])(?:\\.|(?!\1)[^\\\r\n])*\1/g, '""');
    for (const m of noStrings.matchAll(/(?<![A-Za-z0-9_$])(0x[0-9a-fA-F]+|\d{2,6})(?![A-Za-z0-9_$])/g)) {
      push(m[1]!);
    }
  }
  return out;
}

function lineContainsAllDomainLiterals(line: string, literals: string[]): boolean {
  for (const lit of literals) {
    if (!line.includes(lit)) return false;
  }
  // Verify each literal appears as a real literal token (quoted string or standalone number), not a substring of an identifier.
  const present = new Set(extractDomainLiteralsFromLine(line));
  return literals.every(lit => present.has(lit));
}

function pickExtractedSymbol(deletedLines: string[], addedLines: string[], allFileAddedLines: string[]): string | undefined {
  const deletedTokens = new Set<string>();
  for (const dl of deletedLines) {
    const noStr = dl.replace(/(['"`])(?:\\.|(?!\1)[^\\\r\n])*\1/g, '""');
    for (const m of noStr.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]{2,})\b/g)) {
      deletedTokens.add(m[1]!);
    }
  }
  const scoreSymbol = (sym: string, isDecl: boolean): number => {
    if (EXTRACT_SKIP_IDENTS.has(sym) || deletedTokens.has(sym)) return -1;
    let s = isDecl ? 40 : 10;
    if (/^[A-Z][A-Z0-9_]{2,}$/.test(sym)) s += 35; // UPPER_SNAKE constant
    else if (/^(?:is|has|can|should|check|match|allow|skip|ignore|filter|reserved|valid|guard)[A-Z_]/.test(sym)) s += 30;
    else if (sym.length >= 6) s += 10;
    return s;
  };
  let best: { sym: string; score: number } | undefined;
  const consider = (sym: string, isDecl: boolean) => {
    const sc = scoreSymbol(sym, isDecl);
    if (sc <= 0) return;
    if (!best || sc > best.score) best = { sym, score: sc };
  };
  // 1. Direct newly-referenced calls / constants in the hunk's `+` lines
  for (const al of addedLines) {
    const noStr = al.replace(/(['"`])(?:\\.|(?!\1)[^\\\r\n])*\1/g, '""');
    for (const m of noStr.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]{2,})\s*(?:\(|\.(?:has|includes|test)\()/g)) {
      consider(m[1]!, false);
    }
    for (const m of noStr.matchAll(/\b([A-Z][A-Z0-9_]{2,})\b/g)) {
      consider(m[1]!, false);
    }
  }
  // 2. Named constant / helper declarations added in the same file
  for (const al of allFileAddedLines) {
    const m = /^\s*(?:export\s+)?(?:const|let|var|function|def|fn|pub\s+const|pub\s+fn)\s+([A-Za-z_$][A-Za-z0-9_$]{2,})\b/.exec(al);
    if (m?.[1]) consider(m[1], true);
  }
  return best?.sym;
}

export function detectIncompleteExtractions(params: {
  root: string;
  source?: string;
  scope?: string;
  unifiedDiff?: string;
  changedPaths?: ReadonlySet<string>;
  budgetMs?: number;
}): IncompleteExtractionFinding[] {
  const t0 = performance.now();
  const budgetMs = params.budgetMs ?? 5;
  let diffText = params.unifiedDiff;
  if (diffText === undefined) {
    try {
      const args = buildGitDiffArgs(params.source, params.scope, "patch");
      diffText = execFileSync("git", args, {
        cwd: params.root,
        encoding: "utf8",
        timeout: 1_500,
        maxBuffer: 4 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      return [];
    }
  }
  if (!diffText || !diffText.includes("\n-")) return [];

  interface ParsedHunk {
    file: string;
    newLine: number;
    deleted: Array<{ line: number; text: string }>;
    added: string[];
  }
  const hunks: ParsedHunk[] = [];
  const fileAddedLines = new Map<string, string[]>();
  const diffChangedPaths = new Set<string>(params.changedPaths ?? []);

  let curFile = "";
  let curHunk: ParsedHunk | undefined;
  let oldLineNo = 0;
  for (const rawLine of diffText.split(/\r?\n/)) {
    if (rawLine.startsWith("+++ b/")) {
      curFile = normRel(rawLine.slice(6));
      diffChangedPaths.add(curFile);
      curHunk = undefined;
      continue;
    }
    if (rawLine.startsWith("@@ ")) {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(rawLine);
      if (m && curFile && !isTestLikePath(curFile) && CODE_EDGE_EXTS.has(extname(curFile).toLowerCase())) {
        oldLineNo = Number(m[1]);
        curHunk = { file: curFile, newLine: Number(m[2]), deleted: [], added: [] };
        hunks.push(curHunk);
      } else {
        curHunk = undefined;
      }
      continue;
    }
    if (!curHunk) continue;
    if (rawLine.startsWith("-") && !rawLine.startsWith("---")) {
      curHunk.deleted.push({ line: oldLineNo, text: rawLine.slice(1) });
      oldLineNo++;
    } else if (rawLine.startsWith("+") && !rawLine.startsWith("+++")) {
      const txt = rawLine.slice(1);
      curHunk.added.push(txt);
      const list = fileAddedLines.get(curHunk.file) ?? [];
      list.push(txt);
      fileAddedLines.set(curHunk.file, list);
    }
  }

  interface ExtractionCandidate {
    file: string;
    line: number;
    literals: string[];
    extractedSymbol: string;
  }
  const candidates: ExtractionCandidate[] = [];
  const seenCandKey = new Set<string>();
  for (const h of hunks) {
    if (h.deleted.length === 0 || h.added.length === 0) continue;
    const extractedSymbol = pickExtractedSymbol(
      h.deleted.map(d => d.text),
      h.added,
      fileAddedLines.get(h.file) ?? h.added,
    );
    if (!extractedSymbol) continue;
    for (const del of h.deleted) {
      const lits = extractDomainLiteralsFromLine(del.text);
      if (lits.length < 2) continue;
      const key = `${h.file}:${extractedSymbol}:${[...lits].sort().join("|")}`;
      if (seenCandKey.has(key)) continue;
      seenCandKey.add(key);
      candidates.push({
        file: h.file,
        line: h.newLine || del.line,
        literals: lits.slice(0, 6),
        extractedSymbol,
      });
      if (candidates.length >= 8) break;
    }
    if (candidates.length >= 8) break;
  }
  if (candidates.length === 0) return [];

  const scanStart = performance.now();
  const workspaceFiles = collectWorkspaceCodeFiles(params.root, 1200, CODE_EDGE_EXTS, { maxDirs: 400, deadlineMs: Math.max(budgetMs, 5) }).files;
  const findings: IncompleteExtractionFinding[] = [];

  for (const cand of candidates) {
    if (performance.now() - scanStart > budgetMs * 3) break;
    const clones: Array<{ path: string; line: number }> = [];
    const anchorLit = cand.literals[0]!;
    for (const absFile of workspaceFiles) {
      if (performance.now() - scanStart > budgetMs * 3) break;
      const rel = normRel(toDisplayRel(params.root, absFile));
      if (diffChangedPaths.has(rel) || isTestLikePath(rel)) continue;
      let raw: string;
      try {
        const st = statSync(absFile);
        if (!st.isFile() || st.size <= 0 || st.size > 256 * 1024) continue;
        raw = readFileSync(absFile, "utf8");
      } catch {
        continue;
      }
      if (!raw.includes(anchorLit)) continue;
      if (!cand.literals.every(lit => raw.includes(lit))) continue;
      const ext = extname(absFile).toLowerCase();
      const stripped = stripCommentsPreserveLines(normalizeToLF(stripBom(raw).text), ext);
      const lines = stripped.split("\n");
      for (let i = 0; i < lines.length; i++) {
        const lnText = lines[i]!;
        if (!lineContainsAllDomainLiterals(lnText, cand.literals)) continue;
        // Skip if this line is the actual definition of the extracted constant itself
        if (new RegExp(`\\b${escapeRegExp(cand.extractedSymbol)}\\b`).test(lnText)) continue;
        clones.push({ path: rel, line: i + 1 });
        if (clones.length >= 8) break;
      }
      if (clones.length >= 8) break;
    }
    if (clones.length > 0) {
      const litsDisplay = cand.literals.map(l => `'${l}'`).join(", ");
      const clonesDisplay = clones.slice(0, 4).map(c => `${c.path}:${c.line}`).join(", ")
        + (clones.length > 4 ? ` (+${clones.length - 4} more)` : "");
      const message = `[incomplete-extraction] ${cand.file}:${cand.line} extracted (${litsDisplay}) -> ${cand.extractedSymbol}, while ${clones.length} untouched inline clone(s) remain: ${clonesDisplay}`;
      findings.push({
        file: cand.file,
        line: cand.line,
        literals: cand.literals,
        extractedSymbol: cand.extractedSymbol,
        clones,
        message,
        elapsedMs: Math.round((performance.now() - t0) * 100) / 100,
      });
    }
  }
  return findings;
}

function sliceChangedText(content: string, changedRanges?: Array<[number, number]>, contextPad = 2): string {
  if (!changedRanges || changedRanges.length === 0) return content;
  const lines = content.split("\n");
  const picked = new Set<number>();
  for (const [s, e] of changedRanges) {
    const from = Math.max(1, s - contextPad);
    const to = Math.min(lines.length, e + contextPad);
    for (let ln = from; ln <= to; ln++) picked.add(ln);
  }
  return Array.from(picked).sort((a, b) => a - b).map(ln => lines[ln - 1] ?? "").join("\n");
}

function rangeOverlapsAny(startLine: number, endLine: number, changedRanges?: Array<[number, number]>): boolean {
  if (!changedRanges || changedRanges.length === 0) return true;
  return changedRanges.some(([s, e]) => startLine <= e && endLine >= s);
}

function countNewlinesBefore(text: string, index: number): number {
  let count = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  return count;
}

function hasBroadCatchFallbackInWriteModule(content: string, ext: string, changedRanges?: Array<[number, number]>): boolean {
  const stripped = stripCommentsOnly(content, ext);
  const masked = blankOutStringsAndComments(content, ext);

  if (ext === ".py") {
    if (!PY_STATE_WRITE_CALL_RE.test(masked) && !PY_OPEN_WRITE_RE.test(stripped)) return false;
    const lines = stripped.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const m = /^(\s*)except\b([^:]*):/.exec(lines[i]!);
      if (!m) continue;
      const baseIndent = m[1]!.length;
      const header = m[2] ?? "";
      let end = i;
      const bodyLines: string[] = [];
      for (let j = i + 1; j < lines.length; j++) {
        const l = lines[j]!;
        if (!l.trim()) { end = j; continue; }
        const indent = l.length - l.trimStart().length;
        if (indent <= baseIndent) break;
        bodyLines.push(l);
        end = j;
      }
      if (!rangeOverlapsAny(i + 1, end + 1, changedRanges)) continue;
      const body = bodyLines.join("\n");
      if (/\b(?:FileNotFoundError|ENOENT|raise)\b/.test(header + "\n" + body)) continue;
      if (/\breturn\s*(?:\{\s*\}|\[\s*\]|set\(\s*\)|dict\(\s*\)|list\(\s*\)|\{[^\n]*\})/.test(body)) {
        return true;
      }
    }
    return false;
  }

  if (!JS_FS_IMPORT_RE.test(stripped)) return false;
  if (!STATE_WRITE_CALL_RE.test(masked)) return false;

  const catchRe = /\bcatch\s*(?:\([^)]*\))?\s*\{/g;
  let match: RegExpExecArray | null;
  while ((match = catchRe.exec(masked)) !== null) {
    const openBrace = match.index + match[0].length - 1;
    let depth = 0;
    let closeBrace = -1;
    for (let i = openBrace; i < masked.length; i++) {
      const ch = masked[i];
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          closeBrace = i;
          break;
        }
      }
    }
    if (closeBrace < 0) continue;
    const startLine = countNewlinesBefore(masked, match.index);
    const endLine = countNewlinesBefore(masked, closeBrace);
    if (!rangeOverlapsAny(startLine, endLine, changedRanges)) continue;
    const strippedBody = stripped.slice(openBrace + 1, closeBrace);
    const maskedBody = masked.slice(openBrace + 1, closeBrace);
    if (/\bENOENT\b/.test(strippedBody) || /\bthrow\b/.test(maskedBody)) continue;
    if (CATCH_EMPTY_RETURN_RE.test(maskedBody)) return true;
  }
  return false;
}

function extractManifestDepSections(obj: Record<string, unknown> | null): string {
  return JSON.stringify({
    dependencies: obj?.dependencies ?? null,
    devDependencies: obj?.devDependencies ?? null,
    peerDependencies: obj?.peerDependencies ?? null,
    optionalDependencies: obj?.optionalDependencies ?? null,
    workspaces: obj?.workspaces ?? null,
  });
}

function hasAnyManifestDepSection(obj: Record<string, unknown> | null): boolean {
  const isNonEmpty = (v: unknown): boolean => {
    if (Array.isArray(v)) return v.length > 0;
    if (v && typeof v === "object") return Object.keys(v as Record<string, unknown>).length > 0;
    return false;
  };
  return (
    isNonEmpty(obj?.dependencies)
    || isNonEmpty(obj?.devDependencies)
    || isNonEmpty(obj?.peerDependencies)
    || isNonEmpty(obj?.optionalDependencies)
    || isNonEmpty(obj?.workspaces)
  );
}

function packageJsonFallbackLineScan(content: string, changedRanges?: Array<[number, number]>): boolean {
  if (!changedRanges || changedRanges.length === 0) return false;
  const lines = content.split("\n");
  const changedLineSet = new Set<number>();
  for (const [s, e] of changedRanges) {
    for (let ln = Math.max(1, s); ln <= Math.min(lines.length, e); ln++) changedLineSet.add(ln);
  }
  let depth = 0;
  let activeTopKey: string | null = null;
  const depKeys = new Set(["dependencies", "devDependencies", "peerDependencies", "optionalDependencies", "workspaces"]);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const ln = i + 1;
    if (depth === 1) {
      const keyMatch = /^\s*"([^"]+)"\s*:/.exec(line);
      if (keyMatch) activeTopKey = keyMatch[1]!;
    }
    if (changedLineSet.has(ln)) {
      if (MANIFEST_DEP_KEY_RE.test(line)) return true;
      if (activeTopKey && depKeys.has(activeTopKey)) return true;
    }
    let inString = false;
    let escaped = false;
    for (let j = 0; j < line.length; j++) {
      const ch = line[j]!;
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\" && inString) {
        escaped = true;
        continue;
      }
      if (ch === "\"") {
        inString = !inString;
        continue;
      }
      if (inString) continue;
      if (ch === "{" || ch === "[") depth++;
      else if (ch === "}" || ch === "]") {
        depth = Math.max(0, depth - 1);
        if (depth <= 1) activeTopKey = null;
      }
    }
  }
  return false;
}

function packageJsonChangedDepSections(
  content: string,
  relPath: string,
  projectRoot: string,
  changedRanges?: Array<[number, number]>,
  beforeContent?: string,
): boolean {
  // Prefer JSON.parse on before/after manifest sections directly so string values
  // like `"scripts": { "brace": "echo {" }` never corrupt brace-depth tracking.
  let parsed: Record<string, unknown> | null = null;
  try {
    const raw = JSON.parse(content);
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      parsed = raw as Record<string, unknown>;
    }
  } catch {
    return packageJsonFallbackLineScan(content, changedRanges);
  }
  if (!parsed) return false;

  let beforeRaw: string | undefined = typeof beforeContent === "string" ? beforeContent : undefined;
  if (beforeRaw === undefined) {
    try {
      beforeRaw = execFileSync("git", ["show", `HEAD:${relPath}`], {
        cwd: projectRoot,
        encoding: "utf8",
        timeout: 1_500,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      beforeRaw = undefined;
    }
  }
  if (beforeRaw !== undefined) {
    try {
      const rawBefore = JSON.parse(beforeRaw);
      if (rawBefore && typeof rawBefore === "object" && !Array.isArray(rawBefore)) {
        return extractManifestDepSections(parsed) !== extractManifestDepSections(rawBefore as Record<string, unknown>);
      }
    } catch {
      return packageJsonFallbackLineScan(content, changedRanges);
    }
  }

  if (changedRanges && changedRanges.length > 0) {
    return packageJsonFallbackLineScan(content, changedRanges);
  }
  return hasAnyManifestDepSection(parsed);
}

function isRootLockfileUnmodified(projectRoot: string, editedRelPaths: ReadonlySet<string>): boolean {
  const lockPath = join(projectRoot, "package-lock.json");
  if (!existsSync(lockPath)) return false;
  if (editedRelPaths.has("package-lock.json")) return false;
  try {
    const status = execFileSync("git", ["status", "--porcelain", "--", "package-lock.json"], {
      cwd: projectRoot,
      encoding: "utf8",
      timeout: 1_500,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return status.length === 0;
  } catch {
    return true;
  }
}

export function evaluateDiffAttackSurfaceReceipt(params: {
  cwd: string;
  files: readonly AttackSurfaceFileInput[];
  editedPaths?: readonly string[];
  excludeTriggers?: readonly AttackSurfaceTriggerKind[];
  mode?: "inline_edit" | "seams";
}): DiffAttackSurfaceReceipt | undefined {
  if (!Array.isArray(params.files) || params.files.length === 0) return undefined;
  const excluded = new Set<AttackSurfaceTriggerKind>(params.excludeTriggers ?? []);
  if (params.mode === "inline_edit") {
    // Demote regex-only `broad_catch_before_write` heuristics out of inline edit;
    // keep them in explicit `diff({ view: "seams" })`.
    excluded.add("broad_catch_before_write");
  }
  const projectRoot = (() => {
    try { return canonicalExistingPath(detectProjectRoot(params.cwd).root); } catch { return resolve(params.cwd); }
  })();
  const editedRelSet = new Set<string>();
  for (const p of params.editedPaths ?? params.files.map(f => f.path)) {
    const abs = resolve(params.cwd, p);
    const rel = toDisplayRel(projectRoot, abs).replace(/\\/g, "/").replace(/^\.\//, "");
    if (rel) editedRelSet.add(rel);
  }

  const triggeredSet = new Set<AttackSurfaceTriggerKind>();
  const newDedupeKeys: string[] = [];

  for (const file of params.files) {
    const abs = resolve(params.cwd, file.path);
    const rel = toDisplayRel(projectRoot, abs).replace(/\\/g, "/").replace(/^\.\//, "");
    if (!rel || !file.content) continue;
    const content = normalizeToLF(stripBom(file.content).text);
    const ext = extname(rel).toLowerCase();
    const fileTriggers: AttackSurfaceTriggerKind[] = [];

    // Pattern A: CLI/shell launcher hunk touching -i, -l, -ilc, env -0, PATH=, BASH_SOURCE, $0, or exec
    if (
      CLI_LAUNCHER_PATH_RE.test(rel)
      || CLI_LAUNCHER_SHEBANG_RE.test(content.slice(0, 256))
    ) {
      const hunkText = sliceChangedText(content, file.changedRanges, 2);
      if (CLI_LAUNCHER_HUNK_RE.test(hunkText)) {
        fileTriggers.push("cli_launcher");
      }
    }

    // Pattern B: broad catch returning empty/default state in module that writes/renames/overwrites a file
    if (
      !excluded.has("broad_catch_before_write")
      && CODE_EDGE_EXTS.has(ext)
      && !isTestLikePath(rel)
      && hasBroadCatchFallbackInWriteModule(content, ext, file.changedRanges)
    ) {
      fileTriggers.push("broad_catch_before_write");
    }

    // Pattern C: package.json dependency/workspace sections changed while root package-lock.json is unmodified
    if (
      !excluded.has("manifest_deps_lockfile")
      && MANIFEST_PKG_PATH_RE.test(rel)
      && packageJsonChangedDepSections(content, rel, projectRoot, file.changedRanges, file.beforeContent)
      && isRootLockfileUnmodified(projectRoot, editedRelSet)
    ) {
      fileTriggers.push("manifest_deps_lockfile");
    }

    for (const trigger of fileTriggers) {
      if (excluded.has(trigger)) continue;
      const dedupeKey = `${projectRoot}::${trigger}::${rel}`;
      if (emittedAttackSurfaceDigests.has(dedupeKey)) continue;
      newDedupeKeys.push(dedupeKey);
      triggeredSet.add(trigger);
    }
  }

  if (triggeredSet.size === 0) return undefined;
  const triggers = Array.from(triggeredSet).sort() as AttackSurfaceTriggerKind[];
  const uniqueNewKeys = Array.from(new Set(newDedupeKeys)).sort();
  const digest = createHash("sha256")
    .update(uniqueNewKeys.join("|"))
    .digest("hex")
    .slice(0, 16);

  for (const key of uniqueNewKeys) {
    if (emittedAttackSurfaceDigests.size >= MAX_EMITTED_ATTACK_SURFACE_DIGESTS) {
      const oldest = emittedAttackSurfaceDigests.values().next().value;
      if (oldest !== undefined) emittedAttackSurfaceDigests.delete(oldest);
    }
    emittedAttackSurfaceDigests.add(key);
  }

  const lines = triggers.slice(0, 3).map(t => ATTACK_SURFACE_LINES[t]);
  return {
    triggers,
    lines,
    text: lines.join("\n"),
    digest,
  };
}
