import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isSecretWorkspacePath, redactSecretsText } from "../shell/secret-redactor.ts";
import { extractEditedPaths } from "./append-salience.ts";
import { parsePromptSections } from "./prompt-sections.ts";

export const SNAPSHOT_AUTHORITY_BRIDGE_KEY = Symbol.for("pi.agent.jeito.snapshotAuthority.v1");
export const USED_PING_OR_PIPE_SYMBOL = Symbol.for("pi.jeito.usedPingOrPipe.v1");

export const REHYDRATE_MAX_TOTAL_BYTES = 48 * 1024;
export const REHYDRATE_MAX_FILE_BYTES = 16 * 1024;
export const STANDING_CAPSULE_MAX_BYTES = 6 * 1024;
export const MAX_REHYDRATE_TARGETS = 12;
export const MAX_WORKING_SET_FILES = 8;
export const MAX_BOUNDARY_CONTRACT_LINES = 80;
export const BOUNDARY_REANCHOR_SUBAGENT_THRESHOLD = 2;

interface SnapshotAuthorityBridge {
  recordSnapshotAuthority?: (
    canonicalPath: string,
    text: string,
    seenLines?: Iterable<number>,
  ) => { tag: string; digest: string };
}

export interface WorkingSetEntry {
  path: string;
  canonicalPath: string;
  op: "edit" | "write" | "read";
  at: number;
}

export interface CompletionGateSnapshotLike {
  lastMutationSeq: number;
  lastVerifiedSeq: number;
  unverifiedFiles: string[];
  unresolvedFailedTestFiles: string[];
}

export function resolvePlaybooksDir(): string {
  return "jeito:playbooks";
}

function sanitizeFrameSessionKey(raw: string): string {
  return String(raw || "default").replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 64) || "default";
}

function normalizeToLF(text: string): string {
  return text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

function computeSnapshotTag(normalizedText: string): string {
  return createHash("sha256").update(normalizedText).digest("hex").toUpperCase().slice(0, 8);
}

export function isSensitiveRehydratePath(rawPath: string): boolean {
  if (!rawPath || typeof rawPath !== "string") return true;
  if (isSecretWorkspacePath(rawPath)) return true;
  const cleaned = rawPath.trim().replace(/(?:::|:).*$/, "");
  const segments = cleaned.split(/[\\/]+/).filter(Boolean);
  for (const seg of segments) {
    const lc = seg.toLowerCase();
    if (lc === ".ssh" || lc === ".aws" || lc === ".gnupg") return true;
    if (lc === ".env" || lc.startsWith(".env.")) return true;
  }
  const base = (segments[segments.length - 1] ?? cleaned).toLowerCase();
  if (/(?:secret|credential|private[_-]?key)/i.test(base)) return true;
  if (/\.(?:pem|key|p12|pfx|jks)$/.test(base)) return true;
  return false;
}

function isWithinDir(baseDir: string, candidate: string): boolean {
  const normBase = resolve(baseDir);
  const normCand = resolve(candidate);
  if (normCand === normBase) return true;
  const prefix = normBase.endsWith(sep) ? normBase : `${normBase}${sep}`;
  return normCand.startsWith(prefix);
}

function expandTildeLocal(input: string): string {
  const trimmed = input.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return join(homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function extractResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((b: any) => b?.type === "text" && typeof b.text === "string")
      .map((b: any) => b.text)
      .join("\n");
  }
  return "";
}

function truncateToBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let out = text;
  while (out.length > 0 && Buffer.byteLength(out, "utf8") > maxBytes) {
    const excess = Buffer.byteLength(out, "utf8") - maxBytes;
    const step = Math.max(1, Math.floor(excess / 2));
    out = out.slice(0, Math.max(0, out.length - step));
  }
  return out;
}

function splitRehydrateSelector(rawTarget: string): {
  filePart: string;
  lineRange?: { start: number; end?: number };
  headingSelector?: string;
} {
  const trimmed = rawTarget.trim();
  const dcIdx = trimmed.indexOf("::");
  if (dcIdx > 0) {
    return {
      filePart: trimmed.slice(0, dcIdx).trim(),
      headingSelector: trimmed.slice(dcIdx + 2).trim(),
    };
  }
  const minColon = /^[A-Za-z]:/.test(trimmed) ? 2 : 1;
  const colonIdx = trimmed.indexOf(":", minColon);
  if (colonIdx > 0) {
    const suffix = trimmed.slice(colonIdx + 1).trim();
    const rangeMatch = /^L?(\d+)(?:(?:\.\.|-)L?(\d*)|\+L?(\d+))?$/i.exec(suffix);
    if (rangeMatch) {
      const start = Math.max(1, Number.parseInt(rangeMatch[1]!, 10));
      let end: number | undefined;
      if (rangeMatch[3]) {
        const count = Math.max(1, Number.parseInt(rangeMatch[3], 10));
        end = start + count - 1;
      } else if (rangeMatch[2] !== undefined) {
        end = rangeMatch[2] === "" ? undefined : Math.max(start, Number.parseInt(rangeMatch[2], 10));
      } else {
        end = start;
      }
      return { filePart: trimmed.slice(0, colonIdx).trim(), lineRange: { start, end } };
    }
  }
  return { filePart: trimmed };
}

function slugifyHeading(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-");
}

function selectMarkdownHeadingRange(lines: readonly string[], selector: string): { start: number; end: number } | undefined {
  const levelMatch = /^(.*?)(?:#(\d))?$/.exec(selector.trim());
  const rawPath = (levelMatch?.[1] ?? selector).trim().toLowerCase();
  const targetLevel = levelMatch?.[2] ? Number.parseInt(levelMatch[2], 10) : undefined;
  const targetSlug = rawPath.split("/").pop() ?? rawPath;

  let inFence = false;
  const stack: Array<{ level: number; slug: string }> = [];
  let matchIdx = -1;
  let matchLevel = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^(`{3,}|~{3,})/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^(#{1,6})\s+(.+?)(?:\s+#+\s*)?$/.exec(line);
    if (!m) continue;
    const level = m[1]!.length;
    const slug = slugifyHeading(m[2]!);
    while (stack.length > 0 && stack[stack.length - 1]!.level >= level) stack.pop();
    stack.push({ level, slug });
    const fullPath = stack.map((s) => s.slug).join("/");
    if (
      (targetLevel === undefined || level === targetLevel)
      && (fullPath === rawPath || slug === targetSlug)
    ) {
      matchIdx = i;
      matchLevel = level;
      break;
    }
  }
  if (matchIdx < 0) return undefined;

  let endIdx = lines.length - 1;
  inFence = false;
  for (let i = matchIdx + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^(`{3,}|~{3,})/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^(#{1,6})\s+/.exec(line);
    if (m && m[1]!.length <= matchLevel) {
      endIdx = i - 1;
      break;
    }
  }
  return { start: matchIdx + 1, end: endIdx + 1 };
}

function isFrameHandleTarget(target: string): boolean {
  return /^(?:ev_[A-Za-z0-9_-]+|(?:sa|web|prompt|tool|sh|cm):[^\s]+)$/i.test(target.trim());
}

function hydrateFrameHandle(
  handle: string,
  stateHome: string,
  sessionId: string | undefined,
  maxBytes: number,
): string | undefined {
  if (!sessionId) return undefined;
  const frameDir = join(stateHome, "frames", sanitizeFrameSessionKey(sessionId));
  const dbPath = join(frameDir, "frames.sqlite");
  if (!existsSync(dbPath)) return undefined;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    try { db.exec("PRAGMA busy_timeout = 3000;"); } catch {}
    const row = db.prepare(`
      SELECT canonical_id, tool, storage, body, blob_path, preview
      FROM frames
      WHERE canonical_id = ? AND storage != 'tombstone'
      ORDER BY created_ms DESC, rowid DESC
      LIMIT 1
    `).get(handle.trim()) as {
      canonical_id: string;
      tool: string | null;
      storage: string;
      body: string | null;
      blob_path: string | null;
      preview: string | null;
    } | undefined;
    if (!row) return undefined;
    let payload = "";
    if (typeof row.body === "string" && row.body.length > 0) {
      payload = row.body;
    } else if (typeof row.blob_path === "string" && row.blob_path.trim()) {
      const candidateBlob = isAbsolute(row.blob_path) ? row.blob_path : join(frameDir, row.blob_path);
      try {
        const realFrameDir = realpathSync(frameDir);
        const realBlob = realpathSync(candidateBlob);
        if (isWithinDir(realFrameDir, realBlob) && !isSensitiveRehydratePath(realBlob)) {
          payload = readFileSync(realBlob, "utf8");
        }
      } catch {}
    } else if (typeof row.preview === "string") {
      payload = row.preview;
    }
    if (!payload) return undefined;
    const clean = redactSecretsText(payload);
    const header = `[rehydrated frame: ${row.canonical_id}${row.tool ? ` (${row.tool})` : ""}]`;
    const budget = Math.max(128, maxBytes - Buffer.byteLength(header, "utf8") - 16);
    const body = Buffer.byteLength(clean, "utf8") > budget
      ? `${truncateToBytes(clean, budget)}\n…[clipped]`
      : clean;
    return `${header}\n${body}`;
  } catch {
    return undefined;
  } finally {
    if (db) try { db.close(); } catch {}
  }
}

export function createWorkingSetTracker(maxEntries = MAX_WORKING_SET_FILES) {
  const entries = new Map<string, WorkingSetEntry>();

  const recordPath = (rawPath: string, cwd: string, op: "edit" | "write" | "read") => {
    const cleaned = String(rawPath ?? "").trim().replace(/\?\/.+\/[ims]*$/, "").replace(/(?:::|:).*$/, "");
    if (!cleaned || isSensitiveRehydratePath(cleaned)) return;
    const abs = isAbsolute(cleaned) ? resolve(cleaned) : resolve(cwd, expandTildeLocal(cleaned));
    if (isSensitiveRehydratePath(abs)) return;
    let canonicalPath = abs;
    try {
      if (!existsSync(abs) || !statSync(abs).isFile()) return;
      canonicalPath = realpathSync(abs);
    } catch {
      return;
    }
    if (isSensitiveRehydratePath(canonicalPath)) return;
    const rel = relative(cwd, canonicalPath).replace(/\\/g, "/");
    const display = rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : cleaned;
    const prev = entries.get(canonicalPath);
    // Preserve higher-priority "edit"/"write" status when a file is subsequently re-read.
    const effectiveOp = prev && (prev.op === "edit" || prev.op === "write") && op === "read" ? prev.op : op;
    entries.delete(canonicalPath);
    entries.set(canonicalPath, {
      path: display,
      canonicalPath,
      op: effectiveOp,
      at: Date.now(),
    });
    while (entries.size > maxEntries * 3) {
      const oldest = entries.keys().next().value;
      if (!oldest) break;
      entries.delete(oldest);
    }
  };

  return {
    observeToolResult(event: any, cwd: string): void {
      if (!event || event.isError) return;
      const toolName = String(event.toolName ?? "");
      if (toolName === "edit" || toolName === "write") {
        const edited = extractEditedPaths(event);
        for (const p of edited) recordPath(p, cwd, toolName as "edit" | "write");
        return;
      }
      if (toolName === "read") {
        const details = event.details as Record<string, unknown> | undefined;
        if (typeof details?.canonicalPath === "string") {
          recordPath(details.canonicalPath, cwd, "read");
        } else if (typeof details?.path === "string") {
          recordPath(details.path, cwd, "read");
        }
        if (Array.isArray(details?.files)) {
          for (const f of details.files as Array<Record<string, unknown>>) {
            if (typeof f?.canonicalPath === "string") recordPath(f.canonicalPath, cwd, "read");
            else if (typeof f?.path === "string") recordPath(f.path, cwd, "read");
          }
        }
        const input = event.input as Record<string, unknown> | undefined;
        if (typeof input?.path === "string") recordPath(input.path, cwd, "read");
        if (Array.isArray(input?.paths)) {
          for (const p of input.paths) {
            if (typeof p === "string") recordPath(p, cwd, "read");
          }
        }
      }
    },

    topEntries(limit = maxEntries): WorkingSetEntry[] {
      const all = [...entries.values()];
      // Prioritize edited/written files first, then recency.
      all.sort((a, b) => {
        const aMut = a.op === "edit" || a.op === "write" ? 1 : 0;
        const bMut = b.op === "edit" || b.op === "write" ? 1 : 0;
        if (aMut !== bMut) return bMut - aMut;
        return b.at - a.at;
      });
      return all.slice(0, limit);
    },

    reset(): void {
      entries.clear();
    },
  };
}

export function extractStandingPolicySummary(activeAppendPath: string, maxChars = 1100): string {
  if (!activeAppendPath || !existsSync(activeAppendPath)) return "";
  try {
    const raw = readFileSync(activeAppendPath, "utf8");
    const parsed = parsePromptSections(raw);
    const chosen: string[] = [];
    for (const sec of parsed.sections) {
      const id = sec.id.toLowerCase();
      const body = sec.content.trim();
      if (!body) continue;
      if (
        id === "user:model-routing"
        || id.startsWith("user:policy")
        || (id.startsWith("user:") && /(?:do\s+not\s+use|never\b|ban|forbid|strict|routing|must\s+not)/i.test(body))
      ) {
        chosen.push(`[${sec.id}]\n${body}`);
      }
    }
    if (chosen.length === 0) return "";
    const joined = redactSecretsText(chosen.join("\n"));
    return joined.length <= maxChars ? joined : `${joined.slice(0, maxChars - 1)}…`;
  } catch {
    return "";
  }
}

const AUTOMATED_NON_HUMAN_PROMPT_RE =
  /^\s*(?:<acp\b[^>]*>m\d+<\/acp>\s*)?(?:\[T3 Code:\s+the agent in T3 thread\b|Delegated task\s+\S+.*\[(?:completed|failed|cancelled)\]|Sub-agent\s+"[^"]+"\s+(?:completed|failed|cancelled|interrupted|pinged)|Persistent specialist\s+"[^"]+"\s+completed|\[Subagent\s+"|Subagent status:|The subagent_report block below|<subagent_report\b|\[smart:|\[2-strike-invert\]|\[UNRESOLVED FAILING TEST|\[L2_FLAKY_UNRESOLVED)/i;

function stripTrailingHookBanners(rawPrompt: string): string {
  return rawPrompt
    .replace(/\n*\[Zoom-Out Check\][\s\S]*$/i, "")
    .replace(/\n*\[Alignment Check\][\s\S]*$/i, "")
    .trim();
}

function buildHumanIntentSpineFromDb(
  db: DatabaseSync,
  frameDir: string,
  maxChars = 1800,
): string {
  try {
    const rows = db.prepare(`
      SELECT canonical_id, storage, body, blob_path, preview
      FROM frames
      WHERE storage != 'tombstone'
        AND canonical_id LIKE 'prompt:%'
      ORDER BY created_ms ASC, rowid ASC
    `).all() as Array<{
      canonical_id: string;
      storage: string;
      body: string | null;
      blob_path: string | null;
      preview: string | null;
    }>;
    if (rows.length === 0) return "";
    let realFrameDir = frameDir;
    try { realFrameDir = realpathSync(frameDir); } catch {}

    const humanTurns: Array<{ id: string; text: string }> = [];
    for (const r of rows) {
      let payload = "";
      if (typeof r.body === "string" && r.body.trim()) {
        payload = r.body;
      } else if (typeof r.blob_path === "string" && r.blob_path.trim()) {
        const candBlob = isAbsolute(r.blob_path) ? r.blob_path : join(frameDir, r.blob_path);
        try {
          const realBlob = realpathSync(candBlob);
          if (isWithinDir(realFrameDir, realBlob) && !isSensitiveRehydratePath(realBlob)) {
            payload = readFileSync(realBlob, "utf8");
          }
        } catch {}
      } else if (typeof r.preview === "string") {
        payload = r.preview;
      }
      const cleaned = redactSecretsText(stripTrailingHookBanners(payload)).replace(/\s+/g, " ").trim();
      if (!cleaned || AUTOMATED_NON_HUMAN_PROMPT_RE.test(cleaned)) continue;
      humanTurns.push({ id: r.canonical_id, text: cleaned });
    }
    if (humanTurns.length === 0) return "";

    const selectedIdx = new Set<number>();
    selectedIdx.add(0);
    for (let i = Math.max(0, humanTurns.length - 2); i < humanTurns.length; i++) selectedIdx.add(i);
    if (humanTurns.length > 3) {
      const middle = humanTurns
        .map((t, idx) => ({ idx, len: t.text.length }))
        .filter((x) => !selectedIdx.has(x.idx) && x.len >= 40)
        .sort((a, b) => b.len - a.len)
        .slice(0, 2);
      for (const m of middle) selectedIdx.add(m.idx);
    }
    const ordered = [...selectedIdx].sort((a, b) => a - b);
    const perTurnCap = Math.max(220, Math.floor(maxChars / Math.max(1, ordered.length)));
    const lines: string[] = [];
    for (const idx of ordered) {
      const item = humanTurns[idx]!;
      const isLatest = idx >= humanTurns.length - 2;
      const cap = isLatest ? Math.min(640, perTurnCap + 180) : perTurnCap;
      const excerpt = item.text.length <= cap ? item.text : `${item.text.slice(0, cap - 1)}…`;
      lines.push(`- [${item.id}${idx === humanTurns.length - 1 ? " · LATEST" : ""}] ${excerpt}`);
    }
    const joined = lines.join("\n");
    const bounded = joined.length <= maxChars ? joined : `${joined.slice(0, maxChars - 1)}…`;
    return `Verbatim Human-Intent Spine (chronological evolution — latest rulings govern over earlier framing):\n${bounded}`;
  } catch {
    return "";
  }
}

function stripYamlFrontmatter(markdown: string): string {
  return markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/, "").trim();
}

function readSessionActiveGoalExcerpt(
  cwd: string,
  workingSet: ReadonlyArray<WorkingSetEntry>,
  maxChars = 900,
): string {
  const goalTouches = workingSet
    .filter((w) => /(?:^|[\\/])\.pi[\\/]goals[\\/][^\\/]+[\\/]goal\.md$/i.test(w.canonicalPath))
    .sort((a, b) => b.at - a.at);
  const active = goalTouches[0];
  if (!active || !existsSync(active.canonicalPath)) return "";
  try {
    const raw = redactSecretsText(readFileSync(active.canonicalPath, "utf8"));
    const body = stripYamlFrontmatter(raw);
    if (!body) return "";
    const rel = relative(cwd, active.canonicalPath).replace(/\\/g, "/");
    const display = rel && !rel.startsWith("..") ? rel : active.path;
    const excerpt = body.length <= maxChars ? body : `${body.slice(0, maxChars - 1)}…`;
    return `Active Goal (${display} · session-touched notes, subordinate to Human-Intent Spine):\n${excerpt}`;
  } catch {
    return "";
  }
}

function listGitDirtyWorkspaceFiles(cwd: string, limit = 8): string[] {
  try {
    const out = execFileSync("git", ["status", "--porcelain=v1", "-uall", "."], {
      cwd,
      encoding: "utf8",
      timeout: 400,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const results: string[] = [];
    for (const line of out.split(/\r?\n/)) {
      if (line.length < 4) continue;
      const status = line.slice(0, 2);
      if (status.includes("D")) continue;
      const rel = line.slice(3).trim().replace(/^"|"$/g, "");
      if (!rel || isSensitiveRehydratePath(rel)) continue;
      results.push(rel);
      if (results.length >= limit) break;
    }
    return results;
  } catch {
    return [];
  }
}

function loadRepoRehydrateManifest(cwd: string): { always: string[]; maxBytes?: number } | undefined {
  const manifestPath = join(cwd, ".pi", "rehydrate.json");
  if (!existsSync(manifestPath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as { always?: unknown; maxBytes?: unknown };
    if (!parsed || typeof parsed !== "object") return undefined;
    const always = Array.isArray(parsed.always)
      ? parsed.always.filter((x): x is string => typeof x === "string" && x.trim().length > 0).slice(0, MAX_REHYDRATE_TARGETS)
      : [];
    const maxBytes = typeof parsed.maxBytes === "number" && Number.isFinite(parsed.maxBytes) && parsed.maxBytes > 0
      ? Math.min(REHYDRATE_MAX_TOTAL_BYTES, Math.floor(parsed.maxBytes))
      : undefined;
    return always.length > 0 ? { always, maxBytes } : undefined;
  } catch {
    return undefined;
  }
}

function hydrateWorkspaceFileTarget(
  rawTarget: string,
  cwd: string,
  allowedRoots: string[],
  maxBytes: number,
  registerAuthority: boolean,
): { rendered?: string; canonicalPath?: string; tag?: string; refused?: string } {
  const { filePart, lineRange, headingSelector } = splitRehydrateSelector(rawTarget);
  if (!filePart) return {};
  if (isSensitiveRehydratePath(rawTarget) || isSensitiveRehydratePath(filePart)) {
    return { refused: `Refused secret target: ${filePart}` };
  }
  const expanded = expandTildeLocal(filePart);
  const abs = isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);
  if (isSensitiveRehydratePath(abs)) {
    return { refused: `Refused secret target: ${filePart}` };
  }
  if (!allowedRoots.some((root) => isWithinDir(root, abs))) {
    return { refused: `Refused out-of-workspace target: ${filePart}` };
  }
  let canonical: string;
  try {
    const lst = lstatSync(abs);
    canonical = lst.isSymbolicLink() ? realpathSync(abs) : realpathSync(abs);
    if (!statSync(canonical).isFile()) return {};
  } catch {
    return {};
  }
  if (isSensitiveRehydratePath(canonical)) {
    return { refused: `Refused secret target: ${filePart}` };
  }
  if (!allowedRoots.some((root) => isWithinDir(root, canonical))) {
    return { refused: `Refused out-of-workspace target: ${filePart}` };
  }
  const st = statSync(canonical);
  if (st.size > 2 * 1024 * 1024) {
    return { refused: `Skipped >2MB target: ${filePart}` };
  }
  const rawBuf = readFileSync(canonical);
  for (let i = 0; i < Math.min(rawBuf.length, 4096); i++) {
    if (rawBuf[i] === 0) return { refused: `Skipped binary target: ${filePart}` };
  }
  const normalized = normalizeToLF(rawBuf.toString("utf8"));
  const lines = normalized.length === 0 ? [] : normalized.split("\n");

  let startLine = 1;
  let endLine = lines.length;
  if (lineRange) {
    startLine = Math.min(Math.max(1, lineRange.start), Math.max(1, lines.length));
    endLine = lineRange.end !== undefined ? Math.min(lineRange.end, lines.length) : lines.length;
  } else if (headingSelector) {
    const found = selectMarkdownHeadingRange(lines, headingSelector);
    if (found) {
      startLine = found.start;
      endLine = found.end;
    }
  }

  const rel = relative(cwd, canonical).replace(/\\/g, "/");
  const display = rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : filePart;

  // Build numbered lines within byte budget and track exact delivered lines for SnapshotStore!
  const deliveredRows: string[] = [];
  const deliveredLineNums: number[] = [];
  const provisionalHeader = `[${display}#00000000]`;
  let usedBytes = Buffer.byteLength(provisionalHeader, "utf8") + 16;
  let clipped = false;
  for (let ln = startLine; ln <= endLine; ln++) {
    const row = `${ln}:${redactSecretsText(lines[ln - 1] ?? "")}`;
    const rowBytes = Buffer.byteLength(row, "utf8") + 1;
    if (deliveredRows.length > 0 && usedBytes + rowBytes > maxBytes) {
      clipped = true;
      break;
    }
    deliveredRows.push(row);
    deliveredLineNums.push(ln);
    usedBytes += rowBytes;
  }

  let tag = computeSnapshotTag(normalized);
  if (registerAuthority && deliveredLineNums.length > 0) {
    const bridge = (globalThis as any)[SNAPSHOT_AUTHORITY_BRIDGE_KEY] as SnapshotAuthorityBridge | undefined;
    if (typeof bridge?.recordSnapshotAuthority === "function") {
      try {
        const res = bridge.recordSnapshotAuthority(canonical, normalized, deliveredLineNums);
        if (res?.tag) tag = res.tag;
      } catch {}
    }
  }

  const footer = clipped ? `\n…[clipped at ${Math.round(maxBytes / 1024)} KB; continue with read("${display}:${(deliveredLineNums[deliveredLineNums.length - 1] ?? startLine) + 1}-")]` : "";
  return {
    rendered: `[${display}#${tag}]\n${deliveredRows.join("\n")}${footer}`,
    canonicalPath: canonical,
    tag,
  };
}

export interface BuildInTurnRehydrationInput {
  cwd: string;
  sessionId?: string;
  stateHome?: string;
  activeAppendPath?: string;
  rehydrateTargets?: string[];
  workingSet?: WorkingSetEntry[];
  completionGateState?: CompletionGateSnapshotLike;
  maxExplicitBytes?: number;
  maxCapsuleBytes?: number;
}

export interface InTurnRehydrationOutput {
  text: string;
  hydratedFiles: Array<{ path: string; canonicalPath: string; tag: string }>;
  refusedTargets: string[];
  capsuleBytes: number;
  explicitBytes: number;
}

export function buildInTurnPostCompressRehydration(input: BuildInTurnRehydrationInput): InTurnRehydrationOutput {
  const cwd = resolve(input.cwd || process.cwd());
  let realCwd = cwd;
  try { realCwd = realpathSync(cwd); } catch {}
  const stateHome = input.stateHome?.trim()
    || process.env.JEITO_NAVIGATION_HOME?.trim()
    || join(homedir(), ".pi", "navigation");
  const allowedRoots = [realCwd];
  if (input.sessionId) {
    const frameDir = join(stateHome, "frames", sanitizeFrameSessionKey(input.sessionId));
    if (existsSync(frameDir)) {
      try { allowedRoots.push(realpathSync(frameDir)); } catch { allowedRoots.push(resolve(frameDir)); }
    }
  }

  const manifest = loadRepoRehydrateManifest(realCwd);
  const rawTargets = [
    ...(Array.isArray(input.rehydrateTargets) ? input.rehydrateTargets : []),
    ...(manifest?.always ?? []),
  ];
  const dedupedTargets: string[] = [];
  const seenTargets = new Set<string>();
  for (const t of rawTargets) {
    const clean = String(t ?? "").trim();
    if (!clean || clean.length > 256 || seenTargets.has(clean)) continue;
    seenTargets.add(clean);
    dedupedTargets.push(clean);
    if (dedupedTargets.length >= MAX_REHYDRATE_TARGETS) break;
  }

  // Generalized boundary-reanchor contract selection: salience-rank active working-set <=80L
  // contracts, configs, types, and doctrines (VOICE.md, LENS.md, AGENTS.md, types.ts, .d.ts, schema.*).
  if (dedupedTargets.length < MAX_REHYDRATE_TARGETS) {
    const salientContracts = selectSalientSmallContracts(realCwd, input.workingSet ?? [], {
      maxLines: MAX_BOUNDARY_CONTRACT_LINES,
      limit: MAX_REHYDRATE_TARGETS - dedupedTargets.length,
    });
    for (const cand of salientContracts) {
      if (dedupedTargets.length >= MAX_REHYDRATE_TARGETS) break;
      const normRel = cand.rel.replace(/\\/g, "/");
      if (seenTargets.has(normRel) || seenTargets.has(cand.canon)) continue;
      seenTargets.add(normRel);
      dedupedTargets.push(normRel);
    }
  }

  // 1. Explicit rehydrate files & frames (budget up to 48 KB, 16 KB per file)
  const explicitBudget = Math.min(
    REHYDRATE_MAX_TOTAL_BYTES,
    Math.max(1024, input.maxExplicitBytes ?? manifest?.maxBytes ?? REHYDRATE_MAX_TOTAL_BYTES),
  );
  const explicitChunks: string[] = [];
  const hydratedFiles: Array<{ path: string; canonicalPath: string; tag: string }> = [];
  const refusedTargets: string[] = [];
  let explicitBytes = 0;

  for (const target of dedupedTargets) {
    const remaining = explicitBudget - explicitBytes;
    if (remaining < 256) break;
    const perTargetBudget = Math.min(REHYDRATE_MAX_FILE_BYTES, remaining);
    if (isFrameHandleTarget(target)) {
      const frameBlock = hydrateFrameHandle(target, stateHome, input.sessionId, perTargetBudget);
      if (frameBlock) {
        explicitChunks.push(frameBlock);
        explicitBytes += Buffer.byteLength(frameBlock, "utf8") + 2;
      }
      continue;
    }
    const res = hydrateWorkspaceFileTarget(target, realCwd, allowedRoots, perTargetBudget, true);
    if (res.refused) {
      refusedTargets.push(res.refused);
    } else if (res.rendered) {
      explicitChunks.push(res.rendered);
      explicitBytes += Buffer.byteLength(res.rendered, "utf8") + 2;
      if (res.canonicalPath && res.tag) {
        hydratedFiles.push({ path: target, canonicalPath: res.canonicalPath, tag: res.tag });
      }
    }
  }

  // 2. Compact <= 4 KB Standing Policy & Active Working-Set Capsule
  const capsuleBudget = Math.min(
    STANDING_CAPSULE_MAX_BYTES,
    Math.max(512, input.maxCapsuleBytes ?? STANDING_CAPSULE_MAX_BYTES),
  );
  const capsuleSections: string[] = [];
  let capsuleUsed = 0;
  const pushCapsuleSection = (sec: string): boolean => {
    const trimmed = sec.trim();
    if (!trimmed) return false;
    const needed = Buffer.byteLength(trimmed, "utf8") + 2;
    if (capsuleUsed + needed > capsuleBudget) {
      const avail = capsuleBudget - capsuleUsed - 16;
      if (avail < 120) return false;
      const clipped = `${truncateToBytes(trimmed, avail)}…`;
      capsuleSections.push(clipped);
      capsuleUsed += Buffer.byteLength(clipped, "utf8") + 2;
      return false;
    }
    capsuleSections.push(trimmed);
    capsuleUsed += needed;
    return true;
  };

  const capsuleHeader = "[Post-Compress Rehydration Capsule — Standing Policy & Active Working Set]";
  capsuleSections.push(capsuleHeader);
  capsuleUsed += Buffer.byteLength(capsuleHeader, "utf8") + 2;

  // 2a. Standing Policy (user:model-routing & standing bans — ALWAYS preserved first!)
  if (input.activeAppendPath) {
    const policy = extractStandingPolicySummary(input.activeAppendPath, 1100);
    if (policy) {
      pushCapsuleSection(`Standing Policy (do not violate after compress):\n${policy}`);
    }
  }

  // 2b. Verbatim Human-Intent Spine + Epistemic Pins FIRST (ABOVE code #HASHes so code gravity never outranks founder intent!)
  let frameHandlesSection = "";
  if (input.sessionId) {
    const frameDir = join(stateHome, "frames", sanitizeFrameSessionKey(input.sessionId));
    const dbPath = join(frameDir, "frames.sqlite");
    if (existsSync(dbPath)) {
      let db: DatabaseSync | undefined;
      try {
        db = new DatabaseSync(dbPath, { readOnly: true });
        try { db.exec("PRAGMA busy_timeout = 3000;"); } catch {}
        const humanSpine = buildHumanIntentSpineFromDb(db, frameDir, 1800);
        if (humanSpine) pushCapsuleSection(humanSpine);
        const pinRows = db.prepare(`
          SELECT kind, frame_id, summary
          FROM pins
          ORDER BY CASE WHEN kind IN ('ruling', 'dead_end', 'invariant', 'note') THEN 0 ELSE 1 END, created_at DESC, id DESC
          LIMIT 12
        `).all() as Array<{ kind: string; frame_id: string | null; summary: string }>;
        const frameRows = db.prepare(`
          SELECT canonical_id, tool
          FROM frames
          WHERE storage != 'tombstone'
            AND (canonical_id LIKE 'ev_%' OR canonical_id LIKE 'web:%' OR canonical_id LIKE 'sa:%' OR canonical_id LIKE 'tool:%')
          ORDER BY created_ms DESC, rowid DESC
          LIMIT 8
        `).all() as Array<{ canonical_id: string; tool: string | null }>;
        if (pinRows.length > 0) {
          const pinLines = pinRows.map((p) => {
            const tag = p.frame_id ? `[${p.kind} ${p.frame_id}]` : `[${p.kind}]`;
            const clean = redactSecretsText(String(p.summary ?? "")).replace(/\s+/g, " ").trim();
            const short = clean.length > 320 ? `${clean.slice(0, 317)}...` : clean;
            return `- ${tag} ${short}`;
          });
          pushCapsuleSection(`Epistemic Pins (frames.search("<term>") queries pre-compress outputs in <2ms):\n${pinLines.join("\n")}`);
        }
        if (frameRows.length > 0) {
          const handles = frameRows.map((r) => (r.tool && r.canonical_id.startsWith("tool:") ? `${r.canonical_id}(${r.tool})` : r.canonical_id));
          frameHandlesSection = `Frames: ${handles.join(" · ")}`;
        }
      } catch {} finally {
        if (db) try { db.close(); } catch {}
      }
    }
  }

  // 2c. Session-Active Goal Notes (ONLY if touched in this session, frontmatter-stripped, subordinate to Human-Intent Spine)
  const goalExcerpt = readSessionActiveGoalExcerpt(realCwd, input.workingSet ?? [], 900);
  if (goalExcerpt) pushCapsuleSection(goalExcerpt);

  // 2d. JTMS / Verification obligations (never erased by mid-task compress!)
  const gate = input.completionGateState;
  if (gate && (gate.unverifiedFiles.length > 0 || gate.unresolvedFailedTestFiles.length > 0)) {
    const jtmsLines: string[] = [];
    if (gate.unverifiedFiles.length > 0) {
      jtmsLines.push(`- Unverified mutated files: ${gate.unverifiedFiles.slice(0, 8).join(", ")}`);
    }
    if (gate.unresolvedFailedTestFiles.length > 0) {
      jtmsLines.push(`- Unresolved failed test files: ${gate.unresolvedFailedTestFiles.slice(0, 6).join(", ")}`);
    }
    pushCapsuleSection(`Live Verification Obligations:\n${jtmsLines.join("\n")}`);
  }

  // 2e. Active Working Set (placed BELOW Human-Intent Spine & Goal so code #HASHes never outrank founder intent!)
  const workingCandidates: Array<{ path: string; canonicalPath: string; op: string }> = [];
  const seenWorking = new Set<string>();
  for (const w of input.workingSet ?? []) {
    if (seenWorking.has(w.canonicalPath) || isSensitiveRehydratePath(w.canonicalPath)) continue;
    seenWorking.add(w.canonicalPath);
    workingCandidates.push({ path: w.path, canonicalPath: w.canonicalPath, op: w.op });
  }
  for (const dirtyRel of listGitDirtyWorkspaceFiles(realCwd, MAX_WORKING_SET_FILES)) {
    const abs = resolve(realCwd, dirtyRel);
    let canon = abs;
    try {
      if (!existsSync(abs) || !statSync(abs).isFile()) continue;
      canon = realpathSync(abs);
    } catch {
      continue;
    }
    if (seenWorking.has(canon) || isSensitiveRehydratePath(canon)) continue;
    seenWorking.add(canon);
    workingCandidates.push({ path: dirtyRel, canonicalPath: canon, op: "dirty" });
  }
  const activeLines: string[] = [];
  for (const item of workingCandidates.slice(0, MAX_WORKING_SET_FILES)) {
    try {
      const st = statSync(item.canonicalPath);
      if (!st.isFile() || st.size > 2 * 1024 * 1024) continue;
      const raw = readFileSync(item.canonicalPath, "utf8");
      const normalized = normalizeToLF(raw);
      const tag = computeSnapshotTag(normalized);
      const lineCount = normalized.length === 0 ? 0 : normalized.split("\n").length;
      activeLines.push(`- [${item.path}#${tag}] (${item.op} · ${lineCount}L)`);
    } catch {}
  }
  if (activeLines.length > 0) {
    pushCapsuleSection(`Active Working Set (current disk #HASHes):\n${activeLines.join("\n")}`);
  }
  if (frameHandlesSection) pushCapsuleSection(frameHandlesSection);

  if (refusedTargets.length > 0) {
    pushCapsuleSection(`Rehydrate refusals: ${refusedTargets.join("; ")}`);
  }

  const capsuleText = capsuleSections.length > 1 ? truncateToBytes(capsuleSections.join("\n\n"), capsuleBudget) : "";
  const finalParts: string[] = [];
  if (capsuleText) finalParts.push(capsuleText);
  if (explicitChunks.length > 0) {
    finalParts.push(`[Rehydrated Files & Frames (${hydratedFiles.length} file(s) registered in SnapshotStore)]\n${explicitChunks.join("\n\n")}`);
  }

  return {
    text: finalParts.join("\n\n"),
    hydratedFiles,
    refusedTargets,
    capsuleBytes: Buffer.byteLength(capsuleText, "utf8"),
    explicitBytes,
  };
}

export function extractRehydrateTargetsFromCompressEvent(event: any): string[] {
  const out: string[] = [];
  const pushList = (val: unknown) => {
    if (!Array.isArray(val)) return;
    for (const item of val) {
      if (typeof item === "string" && item.trim()) out.push(item.trim());
    }
  };
  pushList(event?.details?.rehydrate);
  pushList(event?.details?.rehydrateTargets);
  pushList(event?.input?.rehydrate);
  pushList(event?.input?.arguments?.rehydrate);
  return [...new Set(out)].slice(0, MAX_REHYDRATE_TARGETS);
}

// ---------------------------------------------------------------------------
// Generalized Boundary-Reanchor Capsule (Post-Compress OR >=2 Subagent Receipts)
// ---------------------------------------------------------------------------

const SALIENT_CONTRACT_BASENAME_RE =
  /^(?:VOICE|LENS|AGENTS|AGENTS\.override|CLAUDE|CONVENTIONS)\.md$|^types\.(?:d\.)?ts$|^schema\.[a-z0-9]+$|^tsconfig(?:\.[^.]+)?\.json$/i;
const SALIENT_CONTRACT_EXT_RE = /\.(?:d\.ts|proto|graphql|gql)$/i;
const SALIENT_CONTRACT_DIR_RE = /(?:^|\/)(?:contracts?|schemas?|config)\/[^/]+\.(?:ya?ml|json|ts|d\.ts|sql|md)$/i;

export function isSalientSmallContractPath(rawPath: string): boolean {
  const norm = String(rawPath ?? "").replace(/\\/g, "/").trim();
  if (!norm || isSensitiveRehydratePath(norm)) return false;
  const base = basename(norm);
  if (SALIENT_CONTRACT_BASENAME_RE.test(base)) return true;
  if (SALIENT_CONTRACT_EXT_RE.test(norm)) return true;
  if (SALIENT_CONTRACT_DIR_RE.test(norm)) return true;
  return false;
}

export function scoreSmallContractSalience(relPath: string, op: string, at: number): number {
  const norm = String(relPath ?? "").replace(/\\/g, "/").trim();
  const base = basename(norm);
  let score = 0;
  if (/^(?:VOICE|LENS|AGENTS|AGENTS\.override)\.md$/i.test(base)) score += 40;
  else if (/^(?:types\.(?:d\.)?ts|schema\.[a-z0-9]+)$/i.test(base) || /\.d\.ts$/i.test(norm)) score += 35;
  else if (/^(?:CLAUDE|CONVENTIONS)\.md$/i.test(base) || /^tsconfig/i.test(base)) score += 28;
  else score += 20;

  if (op === "edit" || op === "write") score += 20;
  else if (op === "read") score += 12;
  else if (op === "dirty") score += 8;

  if (Number.isFinite(at) && at > 0) {
    score += Math.min(10, Math.floor(at / 1_000_000_000_000));
  }
  return score;
}

export function selectSalientSmallContracts(
  realCwd: string,
  workingSet: readonly WorkingSetEntry[],
  opts: { maxLines?: number; limit?: number } = {},
): Array<{ rel: string; canon: string; lineCount: number; salience: number }> {
  let canonCwd = resolve(realCwd);
  try { canonCwd = realpathSync(canonCwd); } catch {}
  const maxLines = opts.maxLines ?? MAX_BOUNDARY_CONTRACT_LINES;
  const limit = opts.limit ?? 6;
  const rawCandidates: Array<{ rel: string; canon: string; op: string; at: number }> = [];
  const seenCanon = new Set<string>();

  for (const w of workingSet) {
    if (!isSalientSmallContractPath(w.path) || seenCanon.has(w.canonicalPath) || isSensitiveRehydratePath(w.canonicalPath)) {
      continue;
    }
    seenCanon.add(w.canonicalPath);
    rawCandidates.push({ rel: w.path, canon: w.canonicalPath, op: w.op, at: w.at });
  }
  for (const dirtyRel of listGitDirtyWorkspaceFiles(canonCwd, MAX_WORKING_SET_FILES * 2)) {
    if (!isSalientSmallContractPath(dirtyRel)) continue;
    const abs = resolve(canonCwd, dirtyRel);
    let canon = abs;
    try {
      if (!existsSync(abs) || !statSync(abs).isFile()) continue;
      canon = realpathSync(abs);
    } catch {
      continue;
    }
    if (seenCanon.has(canon) || isSensitiveRehydratePath(canon)) continue;
    seenCanon.add(canon);
    rawCandidates.push({ rel: dirtyRel, canon, op: "dirty", at: 0 });
  }

  const scored: Array<{ rel: string; canon: string; lineCount: number; salience: number; at: number }> = [];
  for (const cand of rawCandidates) {
    try {
      let resolvedCanon = cand.canon;
      try {
        resolvedCanon = realpathSync(cand.canon);
      } catch {
        resolvedCanon = realpathSync(resolve(canonCwd, cand.rel));
      }
      if (!isWithinDir(canonCwd, resolvedCanon)) continue;
      const st = statSync(resolvedCanon);
      if (!st.isFile() || st.size > REHYDRATE_MAX_FILE_BYTES) continue;
      const normalized = normalizeToLF(readFileSync(resolvedCanon, "utf8"));
      const lineCount = normalized.length === 0 ? 0 : normalized.split("\n").length;
      if (lineCount > maxLines) continue;
      scored.push({
        rel: cand.rel.replace(/\\/g, "/"),
        canon: resolvedCanon,
        lineCount,
        salience: scoreSmallContractSalience(cand.rel, cand.op, cand.at),
        at: cand.at,
      });
    } catch {}
  }

  scored.sort((a, b) => (b.salience - a.salience) || (b.at - a.at) || a.rel.localeCompare(b.rel));
  return scored.slice(0, limit).map(({ rel, canon, lineCount, salience }) => ({ rel, canon, lineCount, salience }));
}

export function buildBoundaryReanchorCapsule(
  input: BuildInTurnRehydrationInput & { triggerReason?: "compress" | "session_compact" | "subagent_receipts" },
): InTurnRehydrationOutput {
  const base = buildInTurnPostCompressRehydration(input);
  if (input.triggerReason === "subagent_receipts" && base.text) {
    return {
      ...base,
      text: base.text.replace(
        "[Post-Compress Rehydration Capsule — Standing Policy & Active Working Set]",
        "[Boundary-Reanchor Capsule — Standing Policy & Salient Active Contracts]",
      ),
    };
  }
  return base;
}
