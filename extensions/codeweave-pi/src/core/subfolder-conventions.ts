// JIT Subfolder Convention Auto-Prime (`read`, `edit`, `write`).
// Walks `dirname(realpath(target))` up to (excluding) `projectRoot`.
// On the first touch of a subdirectory `D` containing an unseen convention file
// (`AGENTS.override.md`, `AGENTS.md`, `CLAUDE.md`, `VOICE.md`, `CONVENTIONS.md`,
// or a leaf `README.md <= 4 KB` in `locales`/`partials`/`schemas`/`adapters`/`tools`),
// seeds `[docPath#HASH]` in `SnapshotStore` and returns `<=45L` inline once per session.

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { detectProjectRoot } from "./project-root.ts";
import { projectNavigationGraphDbPath } from "./navigation-config.ts";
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

function queryLocalSubfolderHighFanInHubs(dirAbs: string, canonRoot: string): Array<{ path: string; fanIn: number }> {
  try {
    const dbPath = projectNavigationGraphDbPath(canonRoot);
    if (!dbPath || !existsSync(dbPath)) return [];
    const sqliteMod = (process as unknown as { getBuiltinModule?: (id: string) => any }).getBuiltinModule?.("node:sqlite");
    if (!sqliteMod?.DatabaseSync) return [];
    const relDir = relative(canonRoot, dirAbs).replace(/\\/g, "/").replace(/\/+$/, "");
    if (!relDir || relDir.startsWith("..")) return [];
    const db = new sqliteMod.DatabaseSync(dbPath, { readOnly: true });
    try {
      const stmt = db.prepare(
        `SELECT target_file, COUNT(DISTINCT source_file) AS fan_in FROM edges WHERE target_file LIKE ? AND source_file != target_file GROUP BY target_file HAVING fan_in > ? ORDER BY fan_in DESC LIMIT 4`,
      );
      const rows = stmt.all(`${relDir}/%`, LOCAL_HUB_FAN_IN_THRESHOLD) as Array<{ target_file: string; fan_in: number }>;
      return rows
        .filter(r => typeof r.target_file === "string" && typeof r.fan_in === "number" && r.fan_in > LOCAL_HUB_FAN_IN_THRESHOLD)
        .map(r => ({ path: r.target_file, fanIn: r.fan_in }));
    } finally {
      db.close();
    }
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
export function primeSubfolderConventions(params: {
  sessionId: string;
  cwd: string;
  targetPath: string;
  projectRoot?: string;
  maxLines?: number;
}): SubfolderConventionPrimeResult | undefined {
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
    const dirName = basename(cur);
    if (!SKIP_DIR_NAMES.has(dirName)) {
      let foundPrimaryInDir = false;
      for (const fname of CONVENTION_FILENAMES) {
        const candidate = join(cur, fname);
        if (!existsSync(candidate)) continue;
        try {
          const st = statSync(candidate);
          if (!st.isFile() || st.size === 0 || st.size > MAX_CONVENTION_FILE_BYTES) continue;
          const canonDoc = safeCanonical(candidate);
          if (canonDoc === canonTarget || isSecretWorkspacePath(canonDoc)) continue;
          if (!sessionSeen.has(canonDoc) && !candidatePaths.includes(canonDoc)) {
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
              if (canonDoc !== canonTarget && !isSecretWorkspacePath(canonDoc) && !sessionSeen.has(canonDoc) && !candidatePaths.includes(canonDoc)) {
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
  const localHubs = !hubDirSet.has(startDir) ? queryLocalSubfolderHighFanInHubs(startDir, canonRoot) : [];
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
      // Dedupe against this session's seen ledger (populated on every single/batch read + SnapshotStore authority)
      // so a convention file (e.g. VOICE.md) already read in this session is NEVER re-emitted, while keeping sessions isolated!
      if (getSessionSeenLedger(sessionId).has(canonDoc)) {
        sessionSeen.add(canonDoc);
        continue;
      }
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

      const relFromCwd = relative(canonCwd, canonDoc).replace(/\\/g, "/");
      const relFromRoot = relative(canonRoot, canonDoc).replace(/\\/g, "/");
      const disp = relFromCwd && !relFromCwd.startsWith("..") ? relFromCwd : relFromRoot;

      const bodyLines = lines.slice(0, shownCount).map((line, idx) => `${idx + 1}:${line}`);
      if (lines.length > shownCount) {
        bodyLines.push(`… (${lines.length - shownCount} more lines — read("${disp}:${shownCount + 1}..${lines.length}"))`);
      }
      const block = `[Subfolder Conventions · ${disp}#${snap.tag}]\n${bodyLines.join("\n")}`;

      sessionSeen.add(canonDoc);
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
