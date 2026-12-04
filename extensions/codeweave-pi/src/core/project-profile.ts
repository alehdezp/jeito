// Fingerprint Project Profiles (~/.config/jeito/projects/*.yaml + built-in non-secret fallback)
// and container-aware failing bash stack-trace [path#HASH] hydration.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import YAML from "yaml";
import type { SeenAuthorityRecord } from "./connected-slice.ts";
import { canonicalExistingPath } from "./path-resolve.ts";
import { canonicalProjectPath, detectProjectRoot } from "./project-root.ts";
import { getSessionSeenLedger } from "./session-seen-ledger.ts";
import { computeDigest, snapshots } from "./snapshot-store.ts";
import { normalizeToLF, splitLogicalLines, stripBom } from "./text-normalize.ts";

export interface PathRewriteRule {
  from: string;
  to: string;
}

export interface ProjectProfile {
  name: string;
  source: "user" | "builtin";
  matchRemote: string[];
  matchPathPrefix: string[];
  pathRewrites: PathRewriteRule[];
  guardrails: string[];
  profilePath?: string;
}

export const BUILTIN_CONTAINER_PATH_REWRITES: readonly PathRewriteRule[] = [
  { from: "/app/", to: "<worktree>/" },
  { from: "/workspace/", to: "<worktree>/" },
  { from: "/usr/src/app/", to: "<worktree>/" },
];

export const BUILTIN_FALLBACK_PROFILE: ProjectProfile = {
  name: "builtin-container-default",
  source: "builtin",
  matchRemote: [],
  matchPathPrefix: [],
  pathRewrites: [...BUILTIN_CONTAINER_PATH_REWRITES],
  guardrails: [],
};

const MAX_STACK_HYDRATE_FILES = 5;
const MAX_STACK_HYDRATE_BYTES = 512 * 1024;
const STACK_WINDOW_RADIUS = 5;

function toStringArray(value: unknown): string[] {
  if (typeof value === "string") {
    const t = value.trim();
    return t ? [t] : [];
  }
  if (Array.isArray(value)) {
    return value.map(v => (typeof v === "string" ? v.trim() : "")).filter(Boolean);
  }
  return [];
}

function expandHome(rawPath: string, homeDir: string): string {
  if (rawPath === "~") return homeDir;
  if (rawPath.startsWith("~/")) return join(homeDir, rawPath.slice(2));
  return rawPath;
}

/** Normalize a git remote URL (SSH, HTTPS, or bare slug) into `owner/repo` lowercase form. */
export function normalizeGitRemoteSlug(raw: string): string | undefined {
  const trimmed = String(raw ?? "").trim().replace(/\.git$/i, "");
  if (!trimmed) return undefined;
  // Already a bare owner/repo slug (no scheme, no @, no :)
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  // SCP-style git@github.com:Owner/Repo
  const scp = trimmed.match(/^[^@/\s]+@[^:/\s]+:(.+)$/);
  if (scp?.[1]) {
    return scp[1].replace(/^\/+/, "").toLowerCase();
  }
  // URL-style https://github.com/Owner/Repo or ssh://git@github.com/Owner/Repo
  const urlMatch = trimmed.match(/^[a-z][a-z0-9+.-]*:\/\/[^/]+\/(.+)$/i);
  if (urlMatch?.[1]) {
    return urlMatch[1].replace(/^\/+/, "").toLowerCase();
  }
  return undefined;
}

/** Resolve the git common directory (handles both regular repos and worktrees with a `.git` file). */
export function resolveGitDirFast(projectRoot: string): { gitDir: string; commonDir: string } | undefined {
  const dotGit = join(projectRoot, ".git");
  if (!existsSync(dotGit)) return undefined;
  try {
    const st = statSync(dotGit);
    if (st.isDirectory()) return { gitDir: dotGit, commonDir: dotGit };
    if (st.isFile()) {
      const content = readFileSync(dotGit, "utf8");
      const m = content.match(/^\s*gitdir:\s*(.+)$/m);
      if (!m?.[1]) return undefined;
      const gitDir = resolve(projectRoot, m[1].trim());
      const commondirFile = join(gitDir, "commondir");
      let commonDir = gitDir;
      if (existsSync(commondirFile)) {
        const relCommon = readFileSync(commondirFile, "utf8").trim();
        if (relCommon) commonDir = resolve(gitDir, relCommon);
      }
      return { gitDir, commonDir };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** Extract `origin` (or first) git remote slug directly from `.git/config` without spawning git. */
export function readGitRemoteSlugFast(projectRoot: string): string | undefined {
  const dirs = resolveGitDirFast(projectRoot);
  if (!dirs) return undefined;
  const configPath = join(dirs.commonDir, "config");
  if (!existsSync(configPath)) return undefined;
  try {
    const raw = readFileSync(configPath, "utf8");
    const lines = raw.split(/\r?\n/);
    let currentRemote: string | undefined;
    let firstRemoteUrl: string | undefined;
    let originUrl: string | undefined;
    for (const line of lines) {
      const section = line.match(/^\s*\[remote\s+"([^"]+)"\]\s*$/);
      if (section?.[1]) {
        currentRemote = section[1];
        continue;
      }
      if (/^\s*\[/.test(line)) {
        currentRemote = undefined;
        continue;
      }
      if (currentRemote) {
        const urlMatch = line.match(/^\s*url\s*=\s*(.+?)\s*$/);
        if (urlMatch?.[1]) {
          if (!firstRemoteUrl) firstRemoteUrl = urlMatch[1];
          if (currentRemote === "origin") originUrl = urlMatch[1];
        }
      }
    }
    const chosen = originUrl ?? firstRemoteUrl;
    return chosen ? normalizeGitRemoteSlug(chosen) : undefined;
  } catch {
    return undefined;
  }
}

function parseProfileDocument(doc: unknown, fallbackName: string, profilePath?: string): ProjectProfile | undefined {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return undefined;
  const raw = doc as Record<string, unknown>;
  const match = raw.match && typeof raw.match === "object" && !Array.isArray(raw.match)
    ? (raw.match as Record<string, unknown>)
    : {};
  const matchRemote = [
    ...toStringArray(match.remote),
    ...toStringArray(match.remotes),
    ...toStringArray(raw.remote),
    ...toStringArray(raw.remotes),
  ]
    .map(r => normalizeGitRemoteSlug(r) ?? r.toLowerCase())
    .filter(Boolean);
  const matchPathPrefix = [
    ...toStringArray(match.pathPrefix),
    ...toStringArray(match.pathPrefixes),
    ...toStringArray(raw.pathPrefix),
    ...toStringArray(raw.pathPrefixes),
  ];

  const rawRewrites = Array.isArray(raw.pathRewrites) ? raw.pathRewrites : [];
  const pathRewrites: PathRewriteRule[] = [];
  for (const item of rawRewrites) {
    if (!item || typeof item !== "object") continue;
    const from = typeof (item as any).from === "string" ? (item as any).from.trim() : "";
    const to = typeof (item as any).to === "string" ? (item as any).to.trim() : "";
    if (from && to) pathRewrites.push({ from, to });
  }

  const guardrails = toStringArray(raw.guardrails);
  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : fallbackName;

  return {
    name,
    source: "user",
    matchRemote: [...new Set(matchRemote)],
    matchPathPrefix: [...new Set(matchPathPrefix)],
    pathRewrites,
    guardrails,
    profilePath,
  };
}

/** Load optional user project profiles from `~/.config/jeito/projects/*.yaml`. */
export function loadProjectProfiles(options: { configDir?: string; homeDir?: string } = {}): ProjectProfile[] {
  const home = options.homeDir ?? homedir();
  const dir = options.configDir ?? join(home, ".config", "jeito", "projects");
  if (!existsSync(dir)) return [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const profiles: ProjectProfile[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !/\.ya?ml$/i.test(entry.name)) continue;
    const full = join(dir, entry.name);
    try {
      const content = readFileSync(full, "utf8");
      const parsed = YAML.parse(content);
      const fallbackName = entry.name.replace(/\.ya?ml$/i, "");
      const profile = parseProfileDocument(parsed, fallbackName, full);
      if (profile) profiles.push(profile);
    } catch {
      // Malformed user YAML never breaks session startup or bash hydration.
    }
  }
  return profiles;
}

/** Resolve the matching ProjectProfile for `cwd`, falling back to built-in container pathRewrites. */
export function resolveProjectProfile(
  cwd: string,
  options: { configDir?: string; homeDir?: string; gitRemoteOverride?: string } = {},
): ProjectProfile {
  const home = options.homeDir ?? homedir();
  const root = detectProjectRoot(cwd, home).root;
  const canonicalRoot = canonicalProjectPath(root);
  const remoteSlug = options.gitRemoteOverride
    ? normalizeGitRemoteSlug(options.gitRemoteOverride)
    : readGitRemoteSlugFast(root);

  const profiles = loadProjectProfiles({ configDir: options.configDir, homeDir: home });
  for (const profile of profiles) {
    const remoteMatched = Boolean(
      remoteSlug && profile.matchRemote.some(candidate => candidate === remoteSlug || remoteSlug.endsWith(`/${candidate}`)),
    );
    const prefixMatched = profile.matchPathPrefix.some(rawPrefix => {
      const expanded = canonicalProjectPath(expandHome(rawPrefix, home));
      return canonicalRoot === expanded || canonicalRoot.startsWith(expanded + sep);
    });
    if (remoteMatched || prefixMatched) {
      // Keep user rules first, then append built-in container defaults for unmatched prefixes.
      const seenFrom = new Set(profile.pathRewrites.map(r => r.from));
      const mergedRewrites = [
        ...profile.pathRewrites,
        ...BUILTIN_CONTAINER_PATH_REWRITES.filter(r => !seenFrom.has(r.from)),
      ];
      return { ...profile, pathRewrites: mergedRewrites };
    }
  }

  return BUILTIN_FALLBACK_PROFILE;
}

/** Rewrite a container/remote path using profile `pathRewrites` rules. */
export function rewriteContainerPath(rawPath: string, projectRoot: string, profile?: ProjectProfile): string {
  let clean = String(rawPath ?? "").trim();
  if (clean.startsWith("file://")) {
    try {
      clean = decodeURIComponent(clean.replace(/^file:\/\//, ""));
    } catch {
      clean = clean.replace(/^file:\/\//, "");
    }
  }
  const normalizedRoot = canonicalProjectPath(projectRoot).replace(/\\/g, "/").replace(/\/+$/, "");
  const rules = profile?.pathRewrites?.length ? profile.pathRewrites : BUILTIN_CONTAINER_PATH_REWRITES;
  for (const rule of rules) {
    const fromNorm = rule.from.replace(/\\/g, "/");
    if (!fromNorm) continue;
    const toNorm = rule.to
      .replace(/<worktree>/gi, normalizedRoot)
      .replace(/<root>/gi, normalizedRoot)
      .replace(/\\/g, "/");
    if (clean.startsWith(fromNorm)) {
      const suffix = clean.slice(fromNorm.length).replace(/^\/+/, "");
      const joined = toNorm.endsWith("/") ? `${toNorm}${suffix}` : `${toNorm}/${suffix}`;
      return joined;
    }
    // Also match when rule.from has trailing slash omitted (e.g. "/app" matching "/app/src/foo.ts")
    const fromNoSlash = fromNorm.replace(/\/+$/, "");
    if (fromNoSlash && clean.startsWith(`${fromNoSlash}/`)) {
      const suffix = clean.slice(fromNoSlash.length + 1);
      const joined = toNorm.endsWith("/") ? `${toNorm}${suffix}` : `${toNorm}/${suffix}`;
      return joined;
    }
  }
  return clean;
}

interface ParsedStackRef {
  rawPath: string;
  line: number;
}

const STACK_PATTERNS: readonly RegExp[] = [
  // Python traceback: File "/app/src/foo.py", line 12
  /File\s+"([^"\r\n]+)",\s*line\s+(\d+)/g,
  // TypeScript tsc: src/foo.ts(12,5): error TS...
  /(?:^|[\s(])((?:file:\/\/)?[A-Za-z0-9_./@-]+\.[A-Za-z0-9]+)\((\d+),\d+\)/gm,
  // Node / JS / TS / Rust / Go / Vite / Vitest / pytest: (/app/src/foo.ts:12:5) or /app/src/foo.ts:12
  /(?:^|[\s(]|-->\s*)((?:file:\/\/)?(?:\/|[A-Za-z0-9_.-]+\/)[A-Za-z0-9_./@-]+\.[A-Za-z0-9]+):(\d+)(?::\d+)?(?=$|[\s),:\]])/gm,
];

function extractStackRefs(outputText: string): ParsedStackRef[] {
  const refs: ParsedStackRef[] = [];
  const seenKey = new Set<string>();
  for (const pattern of STACK_PATTERNS) {
    pattern.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = pattern.exec(outputText)) !== null) {
      const rawPath = (m[1] ?? "").trim();
      const line = Number(m[2]);
      if (!rawPath || !Number.isFinite(line) || line < 1) continue;
      if (rawPath.startsWith("node:") || rawPath.includes("/node_modules/") || rawPath.startsWith("node_modules/")) continue;
      const key = `${rawPath}:${line}`;
      if (seenKey.has(key)) continue;
      seenKey.add(key);
      refs.push({ rawPath, line: Math.floor(line) });
      if (refs.length >= 24) return refs;
    }
  }
  return refs;
}
const STACK_EXCLUDED_SEGMENTS = new Set([
  ".cache",
  "node_modules",
  ".git",
  "target",
  "dist",
  "build",
]);

function isExcludedStackPath(relOrRawPath: string): boolean {
  const normalized = relOrRawPath.replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (STACK_EXCLUDED_SEGMENTS.has(seg)) return true;
    if (seg === ".pi" && segments[i + 1] === "navigation") return true;
  }
  return false;
}


/**
 * Hydrate failing `bash` / test output stack traces into edit-ready `[path#HASH]`
 * windows using project profile `pathRewrites`, recording every shown line in
 * `SnapshotStore` and returning `SeenAuthorityRecord[]` for `details.seen`.
 */
export function hydrateBashStackTrace(
  outputText: string,
  cwd: string,
  root: string,
  profile?: ProjectProfile,
  sessionId?: string,
): { annotations: string[]; seen: SeenAuthorityRecord[] } {
  if (!outputText || typeof outputText !== "string") return { annotations: [], seen: [] };
  const refs = extractStackRefs(outputText);
  if (refs.length === 0) return { annotations: [], seen: [] };

  const canonicalRoot = canonicalProjectPath(root);
  const canonicalCwd = existsSync(cwd) ? canonicalExistingPath(cwd) : canonicalRoot;
  const seenLedger = sessionId ? getSessionSeenLedger(sessionId) : undefined;
  const hydratedByFile = new Map<string, { relPath: string; canonicalPath: string; rawRef: string; line: number }>();

  for (const ref of refs) {
    if (hydratedByFile.size >= MAX_STACK_HYDRATE_FILES * 3) break;
    const rewritten = rewriteContainerPath(ref.rawPath, canonicalRoot, profile);
    const candidates: string[] = [];
    if (rewritten !== ref.rawPath) {
      candidates.push(isAbsolute(rewritten) ? rewritten : resolve(canonicalRoot, rewritten));
    }
    const stripped = ref.rawPath.replace(/^file:\/\//, "");
    candidates.push(isAbsolute(stripped) ? stripped : resolve(canonicalCwd, stripped));
    if (!isAbsolute(stripped)) candidates.push(resolve(canonicalRoot, stripped));

    for (const candidate of candidates) {
      if (isExcludedStackPath(candidate)) continue;
      if (!existsSync(candidate)) continue;
      let st;
      try { st = statSync(candidate); } catch { continue; }
      if (!st.isFile() || st.size > MAX_STACK_HYDRATE_BYTES) continue;
      let canonicalPath: string;
      try { canonicalPath = canonicalExistingPath(candidate); } catch { continue; }
      if (canonicalPath !== canonicalRoot && !canonicalPath.startsWith(canonicalRoot + sep)) continue;
      const relFromRoot = relative(canonicalRoot, canonicalPath).replace(/\\/g, "/");
      if (isExcludedStackPath(relFromRoot) || isExcludedStackPath(ref.rawPath)) continue;
      if (!hydratedByFile.has(canonicalPath)) {
        const relFromCwd = relative(canonicalCwd, canonicalPath).replace(/\\/g, "/");
        const relPath = relFromCwd && !relFromCwd.startsWith("../")
          ? relFromCwd
          : relFromRoot;
        hydratedByFile.set(canonicalPath, {
          relPath: relPath || stripped,
          canonicalPath,
          rawRef: `${ref.rawPath}:${ref.line}`,
          line: ref.line,
        });
      }
      break;
    }
  }

  const annotations: string[] = [];
  const seen: SeenAuthorityRecord[] = [];
  for (const item of hydratedByFile.values()) {
    if (annotations.length >= MAX_STACK_HYDRATE_FILES) break;
    try {
      const buf = readFileSync(item.canonicalPath);
      const probeLen = Math.min(buf.length, 4096);
      let isBinary = false;
      for (let i = 0; i < probeLen; i++) {
        if (buf[i] === 0) { isBinary = true; break; }
      }
      if (isBinary) continue;

      const { text } = stripBom(buf.toString("utf8"));
      const normalized = normalizeToLF(text);
      const { lines } = splitLogicalLines(normalized);
      if (lines.length === 0) continue;

      const center = Math.max(1, Math.min(lines.length, item.line));
      const start = Math.max(1, center - STACK_WINDOW_RADIUS);
      const end = Math.min(lines.length, center + STACK_WINDOW_RADIUS);
      if (seenLedger) {
        const seenCheck = seenLedger.checkNeighbor({
          canonicalPath: item.canonicalPath,
          digest: computeDigest(normalized),
          start,
          end,
        });
        if (seenCheck.elide) continue;
      }
      const seenLines: number[] = [];
      const renderedRows: string[] = [];
      for (let l = start; l <= end; l++) {
        seenLines.push(l);
        renderedRows.push(`${l}:${lines[l - 1] ?? ""}`);
      }
      const snap = snapshots.record(item.canonicalPath, normalized, seenLines);
      const rewrittenNote = item.rawRef.startsWith(item.relPath) ? "" : ` (from ${item.rawRef})`;
      annotations.push(
        `[${item.relPath}#${snap.tag}] L${start}..${end}${rewrittenNote}\n${renderedRows.join("\n")}`,
      );
      seen.push({
        path: item.relPath,
        canonicalPath: item.canonicalPath,
        tag: snap.tag,
        digest: snap.digest,
        intervals: [{ start, end }],
      });
    } catch {
      // Skip unreadable file cleanly.
    }
  }

  return { annotations, seen };
}
