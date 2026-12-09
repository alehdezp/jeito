// JIT Subfolder Convention Auto-Prime (`read`, `edit`, `write`).
// Walks `dirname(realpath(target))` up to (excluding) `projectRoot`.
// On the first touch of a subdirectory `D` containing an unseen convention file
// (`AGENTS.override.md`, `AGENTS.md`, `CLAUDE.md`, `VOICE.md`, `CONVENTIONS.md`,
// or a leaf `README.md <= 4 KB` in `locales`/`partials`/`schemas`/`adapters`/`tools`),
// seeds `[docPath#HASH]` in `SnapshotStore` and returns `<=45L` inline once per session.

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { detectProjectRoot } from "./project-root.ts";
import { graphQueryWithPiNav } from "./pi-nav-native.ts";
import { isSecretWorkspacePath } from "./redaction.ts";
import { snapshots } from "./snapshot-store.ts";
import { getSessionSeenLedger } from "./session-seen-ledger.ts";
import { normalizeToLF, splitLogicalLines, stripBom } from "./text-normalize.ts";

const CONVENTION_FILENAMES = [
  "AGENTS.override.md",
  "AGENTS.md",
  "CLAUDE.md",
  "VOICE.md",
  "CONVENTIONS.md",
] as const;

const LEAF_README_DIR_NAMES = new Set([
  "locales",
  "partials",
  "schemas",
  "adapters",
  "tools",
]);

const MAX_LEAF_README_BYTES = 4 * 1024;
const MAX_CONVENTION_FILE_BYTES = 64 * 1024;
const MAX_INLINE_LINES = 45;
const MAX_WALK_HOPS = 16;
const MAX_SESSIONS = 200;
const MAX_DOCS_PER_TOUCH = 2;

const SKIP_DIR_NAMES = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "dist",
  "build",
  "target",
  ".cache",
  ".pi",
]);

const seenBySession = new Map<string, Set<string>>();
const seenHubDirsBySession = new Map<string, Set<string>>();
const LOCAL_HUB_FAN_IN_THRESHOLD = 20;
const projectFolderAgentsCache = new Map<string, { checkedAt: number; hasExternal: boolean }>();
const PROJECT_FOLDER_AGENTS_TTL_MS = 10_000;

/**
 * Detect whether the repository already ships a project-local Pi folder-instructions extension
 * (e.g. `.pi/extensions/read-folder-agents.ts` / `deliver-folder-agents.mjs`) that emits
 * `--- Folder instructions: <path> ---`. When present, `primeSubfolderConventions` skips
 * `AGENTS.md` / `AGENTS.override.md` so folder rules are NEVER printed twice verbatim.
 */
export function hasProjectFolderAgentsExtension(canonRoot: string): boolean {
  const now = Date.now();
  const cached = projectFolderAgentsCache.get(canonRoot);
  if (cached && now - cached.checkedAt < PROJECT_FOLDER_AGENTS_TTL_MS) {
    return cached.hasExternal;
  }
  let hasExternal = false;
  const extDir = join(canonRoot, ".pi", "extensions");
  try {
    if (existsSync(extDir) && statSync(extDir).isDirectory()) {
      for (const ent of readdirSync(extDir, { withFileTypes: true })) {
        if (!ent.isFile() || !/\.(?:[cm]?[jt]s)$/i.test(ent.name)) continue;
        if (/folder[-_]?agents|agents[-_]?deliver/i.test(ent.name)) {
          hasExternal = true;
          break;
        }
        try {
          const content = readFileSync(join(extDir, ent.name), "utf8");
          if (/deliver-folder-agents|collectFolderAgentsForPaths|---\s*Folder instructions:/i.test(content)) {
            hasExternal = true;
            break;
          }
        } catch {}
      }
    }
  } catch {}
  if (projectFolderAgentsCache.size >= 128) {
    const oldest = projectFolderAgentsCache.keys().next().value;
    if (oldest !== undefined) projectFolderAgentsCache.delete(oldest);
  }
  projectFolderAgentsCache.set(canonRoot, { checkedAt: now, hasExternal });
  return hasExternal;
}

const FOLDER_INSTRUCTIONS_HEADER_RE = /^---\s*Folder instructions:\s*([^\n]+?)\s*---$/gm;
const SUBFOLDER_CONV_HEADER_RE = /^\[Subfolder Conventions · ([^#\]]+)#[0-9A-Fa-f]{8}\]$/gm;

/**
 * Deduplicate overlapping `[Subfolder Conventions · <path>#HASH]` and
 * `--- Folder instructions: <path> ---` blocks in a tool result text, and record any
 * externally injected folder instruction paths into the session's seen set so later
 * tool calls never re-emit them.
 */
export function deduplicateFolderInstructionsText(
  text: string,
  opts?: {
    sessionId?: string;
    root?: string;
    toolName?: string;
    input?: Record<string, unknown>;
    structuredContent?: Record<string, unknown>;
  },
): string {
  if (!text || (!text.includes("[Subfolder Conventions · ") && !text.includes("--- Folder instructions:"))) {
    return text;
  }
  const normalizeDocPath = (raw: string): string => {
    const clean = raw.trim().replace(/\s+\((?:not added|error reading)[^)]*\)$/i, "").replace(/\\/g, "/").replace(/^\.\//, "");
    return clean;
  };
  const normalizeRelDir = (raw: string): string => {
    const clean = normalizeDocPath(raw).replace(/\/+$/, "");
    if (opts?.root && clean.startsWith("/")) {
      const rel = relative(opts.root, clean).replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
      if (rel && !rel.startsWith("..")) return rel;
    }
    return clean;
  };
  // Split into sections anchored at either convention header to remove duplicate blocks for the same path
  const markerRe = /^(?:\[Subfolder Conventions · ([^#\]]+)#[0-9A-Fa-f]{8}\]|---\s*Folder instructions:\s*([^\n]+?)\s*---)$/gm;
  const markers: Array<{ index: number; path: string; kind: "subconv" | "folder" }> = [];
  let match: RegExpExecArray | null;
  while ((match = markerRe.exec(text)) !== null) {
    const isSub = Boolean(match[1]);
    const rawP = (match[1] ?? match[2] ?? "").trim();
    const norm = normalizeDocPath(rawP);
    if (!norm) continue;
    markers.push({ index: match.index, path: norm, kind: isSub ? "subconv" : "folder" });
  }
  if (markers.length === 0) return text;

  // Broad-grep relevance gate: on `grep`, keep subfolder AGENTS.md / convention blocks ONLY when
  // `paths` explicitly targeted that subfolder OR >=30% of returned matches live under that subfolder.
  let grepMatchCountsByPath: Map<string, number> | undefined;
  let grepTotalMatches = 0;
  let grepExplicitDirs: string[] = [];
  if (opts?.toolName === "grep") {
    const rawPaths = opts.input?.paths;
    const pathList = typeof rawPaths === "string"
      ? [rawPaths]
      : Array.isArray(rawPaths)
        ? rawPaths.filter((p): p is string => typeof p === "string")
        : [];
    grepExplicitDirs = pathList.map(normalizeRelDir).filter(Boolean);

    grepMatchCountsByPath = new Map<string, number>();
    const sc = opts.structuredContent;
    if (sc && Array.isArray(sc.matches) && sc.matches.length > 0) {
      for (const row of sc.matches as Array<{ path?: unknown }>) {
        const p = typeof row?.path === "string" ? normalizeRelDir(row.path) : "";
        if (!p) continue;
        grepMatchCountsByPath.set(p, (grepMatchCountsByPath.get(p) ?? 0) + 1);
        grepTotalMatches++;
      }
    } else if (sc && Array.isArray(sc.groups) && sc.groups.length > 0) {
      for (const g of sc.groups as Array<{ path?: unknown; matchCount?: unknown; matches?: unknown[] }>) {
        const p = typeof g?.path === "string" ? normalizeRelDir(g.path) : "";
        if (!p) continue;
        const cnt = typeof g.matchCount === "number" && g.matchCount > 0
          ? g.matchCount
          : Array.isArray(g.matches) && g.matches.length > 0 ? g.matches.length : 1;
        grepMatchCountsByPath.set(p, (grepMatchCountsByPath.get(p) ?? 0) + cnt);
        grepTotalMatches += cnt;
      }
    } else {
      const bodyBeforeMarkers = text.slice(0, markers[0]!.index);
      const hdrRe = /^###\s+\[([^#\]]+)#[0-9A-Fa-f]{8}\](?:[^\n]*?·\s*(\d+)\s+match)?/gm;
      let hm: RegExpExecArray | null;
      while ((hm = hdrRe.exec(bodyBeforeMarkers)) !== null) {
        const p = normalizeRelDir(hm[1] ?? "");
        if (!p) continue;
        const cnt = hm[2] ? Math.max(1, Number(hm[2])) : 1;
        grepMatchCountsByPath.set(p, (grepMatchCountsByPath.get(p) ?? 0) + cnt);
        grepTotalMatches += cnt;
      }
    }
  }

  const isAllowedForBroadGrep = (docRelPath: string): boolean => {
    if (opts?.toolName !== "grep") return true;
    const dir = dirname(docRelPath).replace(/\\/g, "/").replace(/^\.$/, "");
    if (!dir) return true;
    for (const exp of grepExplicitDirs) {
      if (exp === dir || exp.startsWith(`${dir}/`) || dir.startsWith(`${exp}/`)) {
        return true;
      }
    }
    if (!grepMatchCountsByPath || grepTotalMatches === 0) return false;
    let dirMatches = 0;
    for (const [mPath, cnt] of grepMatchCountsByPath) {
      if (mPath === dir || mPath.startsWith(`${dir}/`)) {
        dirMatches += cnt;
      }
    }
    return dirMatches / grepTotalMatches >= 0.3;
  };

  const seenPaths = new Set<string>();
  const kept: string[] = [];
  if (markers[0]!.index > 0) {
    kept.push(text.slice(0, markers[0]!.index).trimEnd());
  }
  let droppedAny = false;
  for (let i = 0; i < markers.length; i++) {
    const cur = markers[i]!;
    const end = i + 1 < markers.length ? markers[i + 1]!.index : text.length;
    const chunk = text.slice(cur.index, end).trim();
    if (seenPaths.has(cur.path)) {
      droppedAny = true;
      continue;
    }
    if (!isAllowedForBroadGrep(cur.path)) {
      droppedAny = true;
      continue;
    }
    seenPaths.add(cur.path);
    if (cur.kind === "folder" && opts?.sessionId && opts?.root) {
      markSubfolderConventionSeen(opts.sessionId, resolve(opts.root, cur.path));
    }
    kept.push(chunk);
  }
  return droppedAny ? kept.filter(Boolean).join("\n\n") : text;
}

function getSessionSet(sessionId: string): Set<string> {
  const key = String(sessionId || "default");
  let set = seenBySession.get(key);
  if (!set) {
    if (seenBySession.size >= MAX_SESSIONS) {
      const oldest = seenBySession.keys().next().value;
      if (oldest !== undefined) seenBySession.delete(oldest);
    }
    set = new Set<string>();
    seenBySession.set(key, set);
  }
  return set;
}

function getSessionHubDirSet(sessionId: string): Set<string> {
  const key = String(sessionId || "default");
  let set = seenHubDirsBySession.get(key);
  if (!set) {
    if (seenHubDirsBySession.size >= MAX_SESSIONS) {
      const oldest = seenHubDirsBySession.keys().next().value;
      if (oldest !== undefined) seenHubDirsBySession.delete(oldest);
    }
    set = new Set<string>();
    seenHubDirsBySession.set(key, set);
  }
  return set;
}

async function queryLocalSubfolderHighFanInHubs(
  dirAbs: string,
  canonRoot: string,
  signal?: AbortSignal,
): Promise<Array<{ path: string; fanIn: number }>> {
  try {
    const relDir = relative(canonRoot, dirAbs).replace(/\\/g, "/").replace(/\/+$/, "");
    if (!relDir || relDir.startsWith("..")) return [];
    const res = await graphQueryWithPiNav<{
      found?: boolean;
      hubs?: Array<{ path?: string; internalIn?: number; externalIn?: number }>;
      entrypoints?: Array<{ path?: string; internalImporters?: number; externalImporters?: number }>;
    }>({
      root: canonRoot,
      op: "dir_topology",
      target: relDir,
      limit: 8,
      timeoutMs: 250,
      signal,
    });
    if (!res?.ready || !res.found) return [];
    const fanInByPath = new Map<string, number>();
    const record = (rawPath: unknown, fanIn: number) => {
      if (typeof rawPath !== "string" || !rawPath.startsWith(`${relDir}/`)) return;
      if (fanIn > LOCAL_HUB_FAN_IN_THRESHOLD) {
        const prev = fanInByPath.get(rawPath) ?? 0;
        if (fanIn > prev) fanInByPath.set(rawPath, fanIn);
      }
    };
    for (const h of res.hubs ?? []) {
      record(h.path, Number(h.internalIn ?? 0) + Number(h.externalIn ?? 0));
    }
    for (const e of res.entrypoints ?? []) {
      record(e.path, Number(e.internalImporters ?? 0) + Number(e.externalImporters ?? 0));
    }
    return [...fanInByPath.entries()]
      .map(([path, fanIn]) => ({ path, fanIn }))
      .sort((a, b) => b.fanIn - a.fanIn || a.path.localeCompare(b.path))
      .slice(0, 4);
  } catch {
    return [];
  }
}
export function markSubfolderConventionSeen(sessionId: string, targetPath: string): void {
  try {
    const canon = existsSync(targetPath) ? realpathSync(targetPath) : resolve(targetPath);
    getSessionSet(sessionId).add(canon);
  } catch {
    getSessionSet(sessionId).add(resolve(targetPath));
  }
}

export function resetSubfolderConventionState(sessionId?: string): void {
  if (!sessionId) {
    seenBySession.clear();
    seenHubDirsBySession.clear();
    projectFolderAgentsCache.clear();
    return;
  }
  seenBySession.delete(String(sessionId));
  seenHubDirsBySession.delete(String(sessionId));
}

export interface SubfolderConventionHit {
  displayPath: string;
  canonicalPath: string;
  hash: string;
  digest: string;
  totalLines: number;
  shownLines: number;
  text: string;
}

export interface SubfolderConventionPrimeResult {
  hits: SubfolderConventionHit[];
  text: string;
}

function safeCanonical(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function isBinaryBuffer(buf: Buffer): boolean {
  const probe = Math.min(buf.length, 4096);
  for (let i = 0; i < probe; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/**
 * Discover and prime unseen subfolder convention docs strictly between
 * `dirname(realpath(targetPath))` and `projectRoot` (excluding `projectRoot`).
 * Seeds each primed doc into `SnapshotStore` and returns formatted `<=45L` blocks.
 */
export async function primeSubfolderConventions(params: {
  sessionId: string;
  cwd: string;
  targetPath: string;
  projectRoot?: string;
  /** Optional scope boundary directory: never walk upward past `scopeDir` or emit docs outside it. */
  scopeDir?: string;
  maxLines?: number;
  signal?: AbortSignal;
  /** Emit `⚠ Local hub fan-in` warnings only on mutating operations (`edit`/`write`), never on read-only `read`/`ls`/`find`. */
  includeLocalHubWarning?: boolean;
}): Promise<SubfolderConventionPrimeResult | undefined> {
  const { sessionId, cwd, targetPath } = params;
  if (!targetPath || isSecretWorkspacePath(targetPath)) return undefined;

  const absTarget = resolve(cwd, targetPath);
  const canonTarget = safeCanonical(absTarget);
  const resolvedProjectRoot = params.projectRoot ?? detectProjectRoot(canonTarget).root;
  const canonRoot = safeCanonical(resolvedProjectRoot);
  const canonCwd = safeCanonical(cwd);

  // Target must be strictly inside projectRoot
  if (canonTarget !== canonRoot && !canonTarget.startsWith(`${canonRoot}${sep}`)) {
    return undefined;
  }

  let startDir: string;
  try {
    startDir = existsSync(canonTarget) && statSync(canonTarget).isDirectory()
      ? canonTarget
      : dirname(canonTarget);
  } catch {
    startDir = dirname(canonTarget);
  }

  if (startDir === canonRoot || !startDir.startsWith(`${canonRoot}${sep}`)) {
    return undefined;
  }
  const canonScopeDir = params.scopeDir ? safeCanonical(resolve(cwd, params.scopeDir)) : undefined;
  if (canonScopeDir && canonScopeDir !== canonRoot) {
    if (startDir !== canonScopeDir && !startDir.startsWith(`${canonScopeDir}${sep}`)) {
      return undefined;
    }
  }
  const skipAgentsFiles = hasProjectFolderAgentsExtension(canonRoot);

  const sessionSeen = getSessionSet(sessionId);
  // If the target itself is a convention doc, mark it seen so we don't duplicate it inline.
  const targetBase = basename(canonTarget);
  if ((CONVENTION_FILENAMES as readonly string[]).includes(targetBase) || targetBase === "README.md") {
    sessionSeen.add(canonTarget);
  }

  const candidatePaths: string[] = [];
  let cur = startDir;
  for (let hop = 0; hop < MAX_WALK_HOPS; hop++) {
    if (cur === canonRoot || !cur.startsWith(`${canonRoot}${sep}`)) break;
    if (canonScopeDir && canonScopeDir !== canonRoot && cur !== canonScopeDir && !cur.startsWith(`${canonScopeDir}${sep}`)) break;
    const dirName = basename(cur);
    if (!SKIP_DIR_NAMES.has(dirName)) {
      let foundPrimaryInDir = false;
      for (const fname of CONVENTION_FILENAMES) {
        if (skipAgentsFiles && (fname === "AGENTS.md" || fname === "AGENTS.override.md")) continue;
        const candidate = join(cur, fname);
        if (!existsSync(candidate)) continue;
        try {
          const st = statSync(candidate);
          if (!st.isFile() || st.size === 0 || st.size > MAX_CONVENTION_FILE_BYTES) continue;
          const canonDoc = safeCanonical(candidate);
          if (canonDoc === canonTarget || isSecretWorkspacePath(canonDoc)) continue;
          if (!candidatePaths.includes(canonDoc)) {
            candidatePaths.push(canonDoc);
          }
          foundPrimaryInDir = true;
          break;
        } catch {}
      }
      if (!foundPrimaryInDir && LEAF_README_DIR_NAMES.has(dirName.toLowerCase())) {
        const readmePath = join(cur, "README.md");
        if (existsSync(readmePath)) {
          try {
            const st = statSync(readmePath);
            if (st.isFile() && st.size > 0 && st.size <= MAX_LEAF_README_BYTES) {
              const canonDoc = safeCanonical(readmePath);
              if (canonDoc !== canonTarget && !isSecretWorkspacePath(canonDoc) && !candidatePaths.includes(canonDoc)) {
                candidatePaths.push(canonDoc);
              }
            }
          } catch {}
        }
      }
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  const hubDirSet = getSessionHubDirSet(sessionId);
  const localHubs = params.includeLocalHubWarning === true && !hubDirSet.has(startDir)
    ? await queryLocalSubfolderHighFanInHubs(startDir, canonRoot, params.signal)
    : [];
  const localHubWarningLine = localHubs.length > 0
    ? `⚠ Local hub fan-in (>${LOCAL_HUB_FAN_IN_THRESHOLD} importers): ${localHubs.map(h => `${h.path} (${h.fanIn})`).join(", ")}`
    : undefined;

  if (candidatePaths.length === 0) {
    if (!localHubWarningLine) return undefined;
    hubDirSet.add(startDir);
    const relDir = relative(canonRoot, startDir).replace(/\\/g, "/");
    return {
      hits: [],
      text: `[Local Hub Warning · ${relDir}]\n${localHubWarningLine}`,
    };
  }

  const lineCap = Math.max(1, Math.min(MAX_INLINE_LINES, params.maxLines ?? MAX_INLINE_LINES));
  const hits: SubfolderConventionHit[] = [];

  for (const canonDoc of candidatePaths.slice(0, MAX_DOCS_PER_TOUCH)) {
    try {
      const rawBuf = readFileSync(canonDoc);
      if (rawBuf.length === 0 || rawBuf.length > MAX_CONVENTION_FILE_BYTES || isBinaryBuffer(rawBuf)) {
        sessionSeen.add(canonDoc);
        continue;
      }
      const { text } = stripBom(rawBuf.toString("utf8"));
      const normalized = normalizeToLF(text);
      const { lines } = splitLogicalLines(normalized);
      const shownCount = Math.min(lines.length, lineCap);
      const seenLines = Array.from({ length: shownCount }, (_, idx) => idx + 1);
      const snap = snapshots.record(canonDoc, normalized, seenLines);
      const seenLedger = getSessionSeenLedger(sessionId);
      const digestKey = `${canonDoc}#${snap.digest}`;
      if (seenLedger.hasDigest(canonDoc, snap.digest)) {
        sessionSeen.add(digestKey);
        continue;
      }

      const relFromCwd = relative(canonCwd, canonDoc).replace(/\\/g, "/");
      const relFromRoot = relative(canonRoot, canonDoc).replace(/\\/g, "/");
      const disp = relFromCwd && !relFromCwd.startsWith("..") ? relFromCwd : relFromRoot;

      const bodyLines = lines.slice(0, shownCount).map((line, idx) => `${idx + 1}:${line}`);
      if (lines.length > shownCount) {
        bodyLines.push(`… (${lines.length - shownCount} more lines — read("${disp}:${shownCount + 1}..${lines.length}"))`);
      }
      const block = `[Subfolder Conventions · ${disp}#${snap.tag}]\n${bodyLines.join("\n")}`;

      sessionSeen.add(digestKey);
      seenLedger.record({
        canonicalPath: canonDoc,
        displayPath: disp,
        digest: snap.digest,
        tag: snap.tag,
        intervals: [{ start: 1, end: Math.max(1, shownCount) }],
        fullDelivered: false,
        outlineDelivered: false,
      });
      hits.push({
        displayPath: disp,
        canonicalPath: canonDoc,
        hash: snap.tag,
        digest: snap.digest,
        totalLines: lines.length,
        shownLines: shownCount,
        text: block,
      });
    } catch {
      sessionSeen.add(canonDoc);
    }
  }

  if (hits.length === 0) return undefined;
  let combinedText = hits.map(h => h.text).join("\n\n");
  if (localHubWarningLine) {
    hubDirSet.add(startDir);
    combinedText = `${combinedText}\n${localHubWarningLine}`;
  }
  return {
    hits,
    text: combinedText,
  };
}
