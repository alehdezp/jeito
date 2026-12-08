// Confidence-Gated Local `rekal` Human-Steering `Why`-Arcs (`intent.sqlite`) — Wave F2.
// - Storage: `~/.pi/navigation/projects/<slug>-<hash12>/intent.sqlite` (`node:sqlite` `DatabaseSync`, WAL, 0 repo bytes).
// - Strict Anti-Echo-Chamber (`RoleHumanSteering` ONLY): ingests ONLY human `role === "user"` session steers
//   (excluding subagent reports, extension steers, compress metadata, and NEVER assistant prose) + high-signal
//   Git commit rationales (`why`/`because`/`constraint`/`revert`/`#issue`, skipping `chore:`/`lint`/`wip` noise).
// - Ancestor Gate (`git merge-base --is-ancestor`, cached per HEAD OID) so abandoned/reverted branches NEVER surface.
// - Confidence Gate (`top1Score >= threshold && (top1Score - top2Score) >= margin`, or exact file+symbol match) -> 0 noise.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, writeFileSync, type Dirent } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { isInsideRoot } from "./doc-code-index.ts";
import { externalProjectStateDir, navigationStateHome } from "./navigation-config.ts";
import { canonicalExistingPath } from "./path-resolve.ts";
import { detectProjectRoot } from "./project-root.ts";
import { redactText } from "./redaction.ts";

export type WhyArcSourceKind = "human_steering" | "commit_rationale" | "manual_record";

export interface WhyArcRecord {
  id: number;
  sourceKind: WhyArcSourceKind;
  authorRole: "user" | "git_commit" | "human";
  commitSha?: string;
  sessionId?: string;
  files: string[];
  symbols: string[];
  summary: string;
  body: string;
  createdAt: string;
  score: number;
  exactFileMatch: boolean;
  exactSymbolMatch: boolean;
}

export interface QueryHumanWhyArcsOptions {
  cwd: string;
  path?: string;
  symbol?: string;
  query?: string;
  limit?: number;
  minScore?: number;
  minMargin?: number;
  sessionsDir?: string;
  env?: Record<string, string | undefined>;
  skipAutoIngest?: boolean;
  skipSessionIngest?: boolean;
}

export interface QueryHumanWhyArcsResult {
  ok: boolean;
  dbPath: string;
  headOid?: string;
  arcs: WhyArcRecord[];
  lines: string[];
  gatedOut: boolean;
  gateReason?: "no_candidates" | "below_threshold" | "ambiguous_margin" | "all_non_ancestor" | "all_symbol_decayed";
  rejectedNonAncestorCount: number;
  decayedSymbolCount?: number;
  ingestedCommits: number;
  ingestedSessions: number;
  ingestedAdrs?: number;
  error?: string;
}

export interface RecordHumanWhyArcOptions {
  cwd: string;
  text: string;
  files?: string[];
  symbols?: string[];
  commitSha?: string;
  sourceKind?: WhyArcSourceKind;
  authorRole?: string;
  role?: string;
  sessionId?: string;
  env?: Record<string, string | undefined>;
}

export interface RecordHumanWhyArcResult {
  ok: boolean;
  dbPath: string;
  id?: number;
  summary?: string;
  error?: string;
}

export interface RecordAgentAssumptionOptions {
  cwd: string;
  assumption: string;
  alternative?: string;
  witness?: string;
  files?: string[];
  symbols?: string[];
  sessionId?: string;
  branch?: string;
  status?: "open" | "confirmed" | "rejected";
  env?: Record<string, string | undefined>;
}

export interface AgentAssumptionRecord {
  id: number;
  role: "provisional_agent_assumption";
  sessionId?: string;
  branch?: string;
  files: string[];
  symbols: string[];
  assumption: string;
  alternative?: string;
  witness?: string;
  status: "open" | "confirmed" | "rejected";
  createdAt: string;
}

export interface RecordAgentAssumptionResult {
  ok: boolean;
  dbPath: string;
  id?: number;
  role: "provisional_agent_assumption";
  activeTaskFramePath?: string;
  error?: string;
}

export interface IntentTierProjectionResult {
  activeTaskFramePath?: string;
  founderTastePath: string;
  tacticalCount: number;
  tasteRuleCount: number;
  founderTasteTokensEst: number;
}

const DEFAULT_MIN_SCORE = 1.2;
const DEFAULT_MIN_MARGIN = 0.35;
const MAX_WHY_LINES = 2;
const MAX_SUMMARY_CHARS = 210;
const MAX_COMMITS_INGEST = 200;
const MAX_SESSION_FILES_SCAN = 24;
const MAX_SESSION_PROBES_PER_CALL = 64;
const MAX_TAIL_READ_BYTES = 8 * 1024 * 1024;
const HEADER_PEEK_BYTES = 4096;
const FOUNDER_TASTE_MAX_CHARS = 960; // <= 250 tokens
const DECAY_CODE_EXTS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".py", ".rs", ".go"]);

const NOISE_COMMIT_SUBJECT_RE = /^(?:chore|style|lint|wip|fmt|format|bump|ci|build|deps)(?:\([^)]*\))?[!:]?\s|^merge\s+(?:branch|pull request|remote-tracking)\b/i;
const REMOVAL_BAN_SIGNAL_RE = /\b(?:kill(?:ed|s|ing)?|ban(?:ned|s|ning)?|forbid(?:s|den|ding)?|prohibit(?:s|ed|ing)?|sigbus|segfault|sigsegv|revert(?:ed|s|ing)?|remov(?:e|es|ed|ing)|eliminat(?:e|es|ed|ing)|prevent(?:s|ed|ing)?)\b/i;
const RATIONALE_SIGNAL_RE = /\b(?:why|because|constraint|invariant|kill(?:ed|s|ing)?|ban(?:ned|s|ning)?|forbid(?:s|den|ding)?|prohibit(?:s|ed|ing)?|sigbus|segfault|sigsegv|revert(?:ed|s|ing)?|remov(?:e|es|ed|ing)|eliminat(?:e|es|ed|ing)|workaround|must(?:\s+not)?|never|avoid|prevent(?:s|ed|ing)?|regression|root cause|trade-?off|decision|intentional(?:ly)?|do not|reason|per\s+(?:adr|rfc|spec|policy)|adr[-\s#]?\d+|rfc[-\s#]?\d+|policy|contract|compliance|rounding|deterministic|idempotent|atomic|instead\s+of|rather\s+than|require[sd]?|enforce[sd]?|guarantee[sd]?|preserv(?:e|es|ed|ing))\b|#[0-9]{2,7}\b|CVE-\d{4}-\d{4,7}/i;
const GIT_INGEST_VERSION = "2";
const FORBIDDEN_ECHO_CHAMBER_RE = /<(?:subagent_report|subagent_result|subagent_task|system-reminder|project_context|addendum|available_skills)|📦\s*\[ACP\]|TASK AS OF THIS BLOCK:|Open objectives:|\[(?:steered|guidepin|auto-steer|completion-claim-gate|stall-watchdog-retry|2-strike-invert)\]|\[stall-guard|thinking-spiral breaker|^(?:Act as the\b|You are `[^`]+`\s*(?:\(|(?:executing|closing|auditing|reviewing)\b))/i;
const LOW_SIGNAL_USER_RE = /^(?:ok|okay|yes|yep|yeah|no|nope|sure|continue|go|go ahead|lgtm|thanks|thank you|looks good|do it|proceed|ship it|approved|done)[.!?\s]*$/i;
const TACTICAL_SHIM_TOKEN_RE = /\b(?:until\s+pr|for\s+now|temporar(?:y|ily)|shim|migration|redesign|sprint|phase\s+\d|do\s+x\s+before|next\s+pr|workaround\s+for\s+today|legacy\s+modal|keep\s+old|branch\s+only|this\s+pr|this\s+ticket|right\s+now|today\s+only|after\s+merge)\b/i;
const UNIVERSAL_TASTE_RE = /\b(?:always|never|must\s+never|must\s+not|prefer\s+.+\s+over|rule:|invariant:|principle:|do\s+not\s+ever)\b/i;

// Cached ancestor checks keyed by `${canonRoot}::${headOid}::${commitSha}`
const ancestorCache = new Map<string, boolean>();
const MAX_ANCESTOR_CACHE = 2048;
const migratedDbPaths = new Set<string>();
const openDbHandles = new Map<string, { db: DatabaseSync; ino: number }>();
const lastSessionIngestAt = new Map<string, number>();
const AMBIENT_SESSION_INGEST_COOLDOWN_MS = 10_000;
let exitHookRegistered = false;

function closeCachedIntentDbs(): void {
  for (const entry of openDbHandles.values()) {
    try { entry.db.close(); } catch {}
  }
  openDbHandles.clear();
}

function setAncestorCache(key: string, val: boolean): void {
  if (ancestorCache.size >= MAX_ANCESTOR_CACHE) {
    const first = ancestorCache.keys().next().value;
    if (first !== undefined) ancestorCache.delete(first);
  }
  ancestorCache.set(key, val);
}

export function clearWhyArcCaches(): void {
  ancestorCache.clear();
  migratedDbPaths.clear();
  lastSessionIngestAt.clear();
  closeCachedIntentDbs();
}

function intentDbPath(projectRoot: string, env: Record<string, string | undefined> = process.env): string {
  const stateDir = externalProjectStateDir(projectRoot, env);
  return join(stateDir, "intent.sqlite");
}

function resolveRepoRoot(cwd: string): string {
  const abs = resolve(cwd);
  const canon = (() => { try { return existsSync(abs) ? canonicalExistingPath(abs) : abs; } catch { return abs; } })();
  const detected = detectProjectRoot(canon).root;
  try { return existsSync(detected) ? canonicalExistingPath(detected) : detected; } catch { return detected; }
}

function normalizeRelFile(repoRoot: string, filePath: string): string {
  const trimmed = String(filePath ?? "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!trimmed) return "";
  if (trimmed.startsWith("/")) {
    const rel = relative(repoRoot, trimmed).replace(/\\/g, "/");
    return rel && !rel.startsWith("..") ? rel : trimmed;
  }
  return trimmed;
}

function compactSummary(raw: string): string {
  const cleaned = redactText(raw)
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map(l => l.trim())
    .filter(Boolean)
    .join(" — ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= MAX_SUMMARY_CHARS) return cleaned;
  return `${cleaned.slice(0, MAX_SUMMARY_CHARS - 1).trimEnd()}…`;
}

function extractSymbolHints(text: string): string[] {
  const out = new Set<string>();
  // Backticked code tokens like `computePrice` or `src/a.ts::foo`
  for (const m of text.matchAll(/`([A-Za-z_$][A-Za-z0-9_$.:/-]{1,80})`/g)) {
    const tok = m[1]!;
    if (tok.includes("::")) {
      const sym = tok.split("::").pop();
      if (sym && /^[A-Za-z_$][A-Za-z0-9_$]{1,60}$/.test(sym)) out.add(sym);
    } else if (/^[A-Za-z_$][A-Za-z0-9_$]{2,60}$/.test(tok)) {
      out.add(tok);
    }
  }
  // Function call references `fooBar(`
  const strippedForCalls = text.replace(/^[a-z]+\([^)\n]*\)!?\s*:\s*/gim, "");
  for (const m of strippedForCalls.matchAll(/\b([a-z][A-Za-z0-9_]{2,48}|[A-Z][A-Za-z0-9_]{2,48})\s*\(/g)) {
    const sym = m[1]!;
    if (sym.length < 4 && !/[A-Z_]/.test(sym)) continue;
    if (!/^(?:if|for|while|switch|catch|return|function|class|import|export|require|console|Object|Array|String|Number|Boolean|Promise|Error|Math|JSON|feat|fix|chore|docs|style|refactor|perf|test|build|ci|revert|security|run|get|set|add|new|del|pop|map|log|read|write|open|close|init|load|save|sync|send|call|exec|eval|parse|check|start|stop|reset|clear|find|list|push|main|next|prev|wait|done|skip|pass|fail|emit|bind|sort|join|trim|copy|move|name|type|kind|size|len|keys|vals|from|with|into|then|else|when|case|default|assert|expect|describe|should|handle|render|update|create|delete|remove|format|filter|reduce|select|insert|append|exists|length|string|number|boolean|object|record|result|option|future|stream|buffer|module|export|import|config|client|server|worker|helper|method|action|status|output|target|source|parent|branch|commit|merged|review|verify|ensure|resolve|request|process|execute|compute|extract|collect|inspect|prepare|compile|connect|publish|refresh|restore|cleanup|replace|compare|convert|matches|invalid|unknown|missing|changed|updated|created|deleted|removed|stopped|started|running|pending|loading|waiting|working|testing|passing|failing|checked|touched|written|reading|writing|calling|looking|keeping|getting|setting|showing|finding|putting|sending|leaving|causing|turning|forcing|avoiding|allowing|blocking|dropping|skipping|breaking|landing|missing|working)$/i.test(sym)) {
      out.add(sym);
    }
  }
  return [...out].slice(0, 24);
}

function extractFileHintsFromText(text: string, repoRoot: string): string[] {
  const out = new Set<string>();
  const re = /(?:^|[\s`'"([\{])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.[A-Za-z0-9]{1,8})(?::\d+|::[A-Za-z0-9_$]+)?(?=[\s`'")\]}:,;]|$)/g;
  for (const m of text.matchAll(re)) {
    const cand = normalizeRelFile(repoRoot, m[1]!);
    if (cand && !cand.startsWith("http")) out.add(cand);
  }
  return [...out].slice(0, 24);
}

function openIntentDb(dbPath: string): DatabaseSync {
  const cached = openDbHandles.get(dbPath);
  if (cached) {
    try {
      const st = statSync(dbPath);
      if (st.isFile() && st.ino === cached.ino) {
        return cached.db;
      }
    } catch {}
    try { cached.db.close(); } catch {}
    openDbHandles.delete(dbPath);
    migratedDbPaths.delete(dbPath);
  }
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 3000;

      CREATE TABLE IF NOT EXISTS why_arcs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_kind TEXT NOT NULL CHECK (source_kind IN ('human_steering', 'commit_rationale', 'manual_record')),
        author_role TEXT NOT NULL CHECK (author_role IN ('user', 'git_commit', 'human')),
        commit_sha TEXT,
        session_id TEXT,
        source_key TEXT UNIQUE NOT NULL,
        files_json TEXT NOT NULL DEFAULT '[]',
        symbols_json TEXT NOT NULL DEFAULT '[]',
        summary TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS why_arcs_fts USING fts5(
        summary,
        body,
        files,
        symbols,
        content='why_arcs',
        content_rowid='id',
        tokenize='porter unicode61'
      );

      CREATE TRIGGER IF NOT EXISTS why_arcs_ai AFTER INSERT ON why_arcs BEGIN
        INSERT INTO why_arcs_fts(rowid, summary, body, files, symbols)
        VALUES (new.id, new.summary, new.body, new.files_json, new.symbols_json);
      END;

      CREATE TRIGGER IF NOT EXISTS why_arcs_ad AFTER DELETE ON why_arcs BEGIN
        INSERT INTO why_arcs_fts(why_arcs_fts, rowid, summary, body, files, symbols)
        VALUES ('delete', old.id, old.summary, old.body, old.files_json, old.symbols_json);
      END;

      CREATE TRIGGER IF NOT EXISTS why_arcs_au AFTER UPDATE ON why_arcs BEGIN
        INSERT INTO why_arcs_fts(why_arcs_fts, rowid, summary, body, files, symbols)
        VALUES ('delete', old.id, old.summary, old.body, old.files_json, old.symbols_json);
        INSERT INTO why_arcs_fts(rowid, summary, body, files, symbols)
        VALUES (new.id, new.summary, new.body, new.files_json, new.symbols_json);
      END;

      CREATE TABLE IF NOT EXISTS ingest_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS session_watermarks (
        session_path TEXT PRIMARY KEY,
        size_bytes INTEGER NOT NULL,
        mtime_ms INTEGER NOT NULL,
        cwd TEXT NOT NULL DEFAULT '',
        ingested_offset INTEGER NOT NULL DEFAULT 0,
        session_id TEXT NOT NULL DEFAULT ''
      );

      CREATE TABLE IF NOT EXISTS agent_assumptions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        role TEXT NOT NULL CHECK (role = 'provisional_agent_assumption'),
        session_id TEXT,
        branch TEXT,
        files_json TEXT NOT NULL DEFAULT '[]',
        symbols_json TEXT NOT NULL DEFAULT '[]',
        assumption TEXT NOT NULL,
        alternative TEXT,
        witness TEXT,
        status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'confirmed', 'rejected')),
        created_at TEXT NOT NULL
      );
    `);
    // Safe forward migration for existing DBs created before `session_watermarks.session_id` existed (cached per DB path).
    if (!migratedDbPaths.has(dbPath)) {
      const wmCols = db.prepare("PRAGMA table_info(session_watermarks)").all() as Array<{ name?: string }>;
      if (!wmCols.some(c => c.name === "session_id")) {
        db.exec("ALTER TABLE session_watermarks ADD COLUMN session_id TEXT NOT NULL DEFAULT ''");
      }
      migratedDbPaths.add(dbPath);
    }
  } catch (err) {
    try { db.close(); } catch {}
    throw err;
  }
  try {
    const st = statSync(dbPath);
    if (openDbHandles.size >= 16) {
      const oldestKey = openDbHandles.keys().next().value;
      if (oldestKey !== undefined) {
        try { openDbHandles.get(oldestKey)?.db.close(); } catch {}
        openDbHandles.delete(oldestKey);
      }
    }
    openDbHandles.set(dbPath, { db, ino: st.ino });
    if (!exitHookRegistered) {
      exitHookRegistered = true;
      process.once("exit", closeCachedIntentDbs);
    }
  } catch {}
  return db;
}

function evictCachedIntentDb(dbPath: string, db?: DatabaseSync): void {
  const cached = openDbHandles.get(dbPath);
  if (cached) {
    try { cached.db.close(); } catch {}
    openDbHandles.delete(dbPath);
  }
  if (db && db !== cached?.db) {
    try { db.close(); } catch {}
  }
  migratedDbPaths.delete(dbPath);
}

function isSqliteHandleOrSchemaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  const code = typeof (err as { code?: unknown })?.code === "string"
    ? String((err as { code?: string }).code)
    : "";
  return /no such table|no such column|database schema has changed|malformed|not a database|corrupt|disk i\/o|readonly|database is (?:not open|closed)|unable to open|sqlite/i.test(`${code} ${msg}`);
}

function withIntentDb<T>(dbPath: string, fn: (db: DatabaseSync) => T): T {
  const wasCached = openDbHandles.has(dbPath);
  const db = openIntentDb(dbPath);
  try {
    return fn(db);
  } catch (err) {
    if (!isSqliteHandleOrSchemaError(err)) throw err;
    evictCachedIntentDb(dbPath, db);
    const msg = err instanceof Error ? err.message : String(err ?? "");
    const shouldRetry = wasCached || /no such table|no such column|database schema has changed|database is (?:not open|closed)/i.test(msg);
    if (!shouldRetry) throw err;
    const freshDb = openIntentDb(dbPath);
    try {
      return fn(freshDb);
    } catch (retryErr) {
      if (isSqliteHandleOrSchemaError(retryErr)) {
        evictCachedIntentDb(dbPath, freshDb);
      }
      throw retryErr;
    }
  }
}

function resolveGitDirFast(repoRoot: string): { gitDir: string; commonDir: string } | undefined {
  const dotGit = join(repoRoot, ".git");
  try {
    const st = statSync(dotGit);
    if (st.isDirectory()) return { gitDir: dotGit, commonDir: dotGit };
    if (st.isFile()) {
      const raw = readFileSync(dotGit, "utf8").trim();
      const m = /^gitdir:\s*(.+)$/i.exec(raw);
      if (!m?.[1]) return undefined;
      const gitDir = resolve(repoRoot, m[1].trim());
      const commonFile = join(gitDir, "commondir");
      let commonDir = gitDir;
      if (existsSync(commonFile)) {
        const relCommon = readFileSync(commonFile, "utf8").trim();
        if (relCommon) commonDir = resolve(gitDir, relCommon);
      }
      return { gitDir, commonDir };
    }
  } catch {}
  return undefined;
}

function getHeadOid(repoRoot: string): string | undefined {
  // Fast <0.1ms path: read `.git/HEAD` directly (avoids ~15-20ms `git rev-parse HEAD` fork on every warm query!)
  try {
    const dirs = resolveGitDirFast(repoRoot);
    if (dirs) {
      const headRaw = readFileSync(join(dirs.gitDir, "HEAD"), "utf8").trim();
      if (/^[0-9a-f]{40}$/i.test(headRaw)) return headRaw;
      const refMatch = /^ref:\s*(.+)$/.exec(headRaw);
      if (refMatch?.[1]) {
        const refName = refMatch[1].trim();
        const looseRef = join(dirs.commonDir, refName);
        if (existsSync(looseRef)) {
          const oid = readFileSync(looseRef, "utf8").trim();
          if (/^[0-9a-f]{40}$/i.test(oid)) return oid;
        }
        const packedRefs = join(dirs.commonDir, "packed-refs");
        if (existsSync(packedRefs)) {
          const content = readFileSync(packedRefs, "utf8");
          for (const line of content.split("\n")) {
            if (!line || line.startsWith("#") || line.startsWith("^")) continue;
            const sp = line.indexOf(" ");
            if (sp > 0 && line.slice(sp + 1).trim() === refName) {
              const oid = line.slice(0, sp).trim();
              if (/^[0-9a-f]{40}$/i.test(oid)) return oid;
            }
          }
        }
      }
    }
  } catch {}
  try {
    const out = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 2_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return /^[0-9a-f]{7,40}$/i.test(out) ? out : undefined;
  } catch {
    return undefined;
  }
}

function isCommitAncestorOfHead(repoRoot: string, headOid: string, commitSha: string): boolean {
  const sha = commitSha.trim();
  if (!sha || !headOid) return false;
  if (sha === headOid || headOid.startsWith(sha)) return true;
  const key = `${repoRoot}::${headOid}::${sha}`;
  const cached = ancestorCache.get(key);
  if (cached !== undefined) return cached;
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", sha, headOid], {
      cwd: repoRoot,
      timeout: 2_000,
      stdio: ["ignore", "ignore", "ignore"],
    });
    setAncestorCache(key, true);
    return true;
  } catch {
    setAncestorCache(key, false);
    return false;
  }
}

function insertWhyArc(
  db: DatabaseSync,
  arc: {
    sourceKind: WhyArcSourceKind;
    authorRole: "user" | "git_commit" | "human";
    commitSha?: string | null;
    sessionId?: string | null;
    sourceKey: string;
    files: string[];
    symbols: string[];
    summary: string;
    body: string;
    createdAt: string;
  },
): number | undefined {
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO why_arcs
      (source_kind, author_role, commit_sha, session_id, source_key, files_json, symbols_json, summary, body, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const info = stmt.run(
    arc.sourceKind,
    arc.authorRole,
    arc.commitSha ?? null,
    arc.sessionId ?? null,
    arc.sourceKey,
    JSON.stringify([...new Set(arc.files.filter(Boolean))]),
    JSON.stringify([...new Set(arc.symbols.filter(Boolean))]),
    arc.summary,
    arc.body,
    arc.createdAt,
  );
  return Number(info.changes ?? 0) > 0 ? Number(info.lastInsertRowid) : undefined;
}

function getMeta(db: DatabaseSync, key: string): string | undefined {
  const row = db.prepare("SELECT value FROM ingest_meta WHERE key = ?").get(key) as { value?: string } | undefined;
  return typeof row?.value === "string" ? row.value : undefined;
}

function setMeta(db: DatabaseSync, key: string, value: string): void {
  db.prepare("INSERT INTO ingest_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}

/**
 * Ingest high-signal Git commit rationales (`git log -n 200`), skipping `chore:`/`lint`/`wip`
 * noise unless the commit body contains an explicit rationale paragraph.
 */
function ingestGitCommitRationales(db: DatabaseSync, repoRoot: string, headOid?: string): number {
  const currentHead = headOid ?? getHeadOid(repoRoot);
  if (!currentHead) return 0;
  if (getMeta(db, "last_git_head") === currentHead && getMeta(db, "git_ingest_version") === GIT_INGEST_VERSION) return 0;

  let rawLog = "";
  try {
    rawLog = execFileSync(
      "git",
      ["log", `-n`, String(MAX_COMMITS_INGEST), "--no-merges", "--format=%x1e%H%x1f%aI%x1f%s%x1f%b%x1f", "--name-only"],
      {
        cwd: repoRoot,
        encoding: "utf8",
        timeout: 4_000,
        maxBuffer: 4 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
  } catch {
    return 0;
  }

  let inserted = 0;
  const records = rawLog.split("\x1e").filter(r => r.trim().length > 0);
  for (const rec of records) {
    const parts = rec.split("\x1f");
    if (parts.length < 4) continue;
    const sha = (parts[0] ?? "").trim();
    const dateIso = (parts[1] ?? "").trim() || new Date().toISOString();
    const subject = (parts[2] ?? "").trim();
    const bodyRaw = (parts[3] ?? "").trim();
    const filesRaw = (parts[4] ?? "")
      .split("\n")
      .map(l => l.trim())
      .filter(Boolean);

    if (!/^[0-9a-f]{7,40}$/i.test(sha)) continue;
    const bodyHasSignal = RATIONALE_SIGNAL_RE.test(bodyRaw);
    const subjectHasSignal = RATIONALE_SIGNAL_RE.test(subject);
    const isRemovalOrCrashCommit = REMOVAL_BAN_SIGNAL_RE.test(subject) || REMOVAL_BAN_SIGNAL_RE.test(bodyRaw);
    const isSubstantiveCommit = /^(?:feat|fix|refactor|perf|security|revert|seal)(?:\([^)]*\))?!?:\s+.{12,}/i.test(subject)
      && (bodyHasSignal || subjectHasSignal || isRemovalOrCrashCommit);
    if (NOISE_COMMIT_SUBJECT_RE.test(subject) && !bodyHasSignal && !isRemovalOrCrashCommit) continue;
    if (!bodyHasSignal && !subjectHasSignal && !isRemovalOrCrashCommit && !isSubstantiveCommit) continue;

    // Extract rationale paragraphs
    const rationaleParas = bodyRaw
      .split(/\n{2,}/)
      .map(p => p.trim())
      .filter(p => p.length > 0 && RATIONALE_SIGNAL_RE.test(p));
    const combinedText = rationaleParas.length > 0
      ? `${subject}\n${rationaleParas.join("\n")}`
      : `${subject}${bodyRaw ? `\n${bodyRaw}` : ""}`;

    const redactedBody = redactText(combinedText).slice(0, 2000);
    const summary = compactSummary(rationaleParas[0] ? `${subject}: ${rationaleParas[0]}` : combinedText);
    if (!summary) continue;

    const files = [...new Set([
      ...filesRaw.map(f => normalizeRelFile(repoRoot, f)),
      ...extractFileHintsFromText(combinedText, repoRoot),
    ])].filter(Boolean);
    const symbols = extractSymbolHints(combinedText);

    const id = insertWhyArc(db, {
      sourceKind: "commit_rationale",
      authorRole: "git_commit",
      commitSha: sha,
      sourceKey: `commit:${sha}`,
      files,
      symbols,
      summary,
      body: redactedBody,
      createdAt: dateIso,
    });
    if (id !== undefined) inserted++;
  }

  setMeta(db, "last_git_head", currentHead);
  setMeta(db, "git_ingest_version", GIT_INGEST_VERSION);
  return inserted;
}

/**
 * Ingest repository ADR / decision Markdown documents (`docs/adr*.md`, `docs/decisions/*.md`, etc.)
 * into `intent.sqlite` with mtime/size fingerprinting so warm calls do minimal stat-only work.
 */
function ingestRepoAdrDocs(db: DatabaseSync, repoRoot: string): number {
  const adrDirs = [
    join(repoRoot, "docs"),
    join(repoRoot, "docs", "adr"),
    join(repoRoot, "docs", "adrs"),
    join(repoRoot, "docs", "decisions"),
    join(repoRoot, "adr"),
    join(repoRoot, "adrs"),
  ];
  const candidateFiles: Array<{ abs: string; rel: string; mtimeMs: number; size: number }> = [];
  const seenAbs = new Set<string>();

  for (const dir of adrDirs) {
    if (!existsSync(dir)) continue;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    const dirRel = relative(repoRoot, dir).replace(/\\/g, "/").toLowerCase();
    const isDedicatedAdrDir = /(?:^|\/)(?:adrs?|decisions)$/.test(dirRel);
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      const lowerName = ent.name.toLowerCase();
      if (!lowerName.endsWith(".md") && !lowerName.endsWith(".mdx")) continue;
      if (!isDedicatedAdrDir && !/(?:^|[-_])(?:adr|rfc|decision)[-_0-9]/i.test(lowerName)) continue;
      const abs = join(dir, ent.name);
      if (seenAbs.has(abs)) continue;
      seenAbs.add(abs);
      try {
        const st = statSync(abs);
        if (!st.isFile() || st.size === 0 || st.size > 128 * 1024) continue;
        candidateFiles.push({
          abs,
          rel: normalizeRelFile(repoRoot, abs),
          mtimeMs: Math.floor(st.mtimeMs),
          size: st.size,
        });
      } catch {}
      if (candidateFiles.length >= 40) break;
    }
    if (candidateFiles.length >= 40) break;
  }
  if (candidateFiles.length === 0) return 0;

  candidateFiles.sort((a, b) => a.rel.localeCompare(b.rel));
  const fingerprint = candidateFiles.map(f => `${f.rel}:${f.size}:${f.mtimeMs}`).join("|");
  if (getMeta(db, "last_adr_fingerprint") === fingerprint) return 0;

  let inserted = 0;
  for (const cf of candidateFiles) {
    let raw = "";
    try {
      raw = readFileSync(cf.abs, "utf8");
    } catch {
      continue;
    }
    if (!raw.trim()) continue;
    if (/^(?:status\s*:\s*(?:superseded|deprecated|rejected)|superseded[-_]?by\s*:)/im.test(raw.slice(0, 600))) continue;

    const titleMatch = /^#\s+(.+)$/m.exec(raw);
    const title = titleMatch?.[1]?.trim() || basename(cf.rel, extname(cf.rel));
    const bodyNoFm = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
    const decisionMatch = /^##+\s+(?:Decision|Context|Rationale|Summary)\b[^\n]*\n+([\s\S]*?)(?=\n##+\s+|$)/im.exec(bodyNoFm);
    const excerpt = decisionMatch?.[1]?.trim() || bodyNoFm.replace(/^#[^\n]*\n+/, "").trim();
    const summary = compactSummary(`${title}: ${excerpt}`);
    if (!summary) continue;

    const files = [...new Set([
      cf.rel,
      ...extractFileHintsFromText(raw, repoRoot),
    ])].filter(Boolean);
    const symbols = extractSymbolHints(raw);
    const redactedBody = redactText(bodyNoFm).slice(0, 2000);
    const sourceKey = `adr:${cf.rel}`;

    const existing = db.prepare("SELECT id, body FROM why_arcs WHERE source_key = ?").get(sourceKey) as { id?: number; body?: string } | undefined;
    if (existing?.id !== undefined) {
      if (existing.body !== redactedBody) {
        db.prepare(
          "UPDATE why_arcs SET files_json = ?, symbols_json = ?, summary = ?, body = ?, created_at = ? WHERE id = ?",
        ).run(JSON.stringify(files), JSON.stringify(symbols), summary, redactedBody, new Date(cf.mtimeMs).toISOString(), existing.id);
        inserted++;
      }
      continue;
    }

    const id = insertWhyArc(db, {
      sourceKind: "manual_record",
      authorRole: "human",
      commitSha: null,
      sessionId: null,
      sourceKey,
      files,
      symbols,
      summary,
      body: redactedBody,
      createdAt: new Date(cf.mtimeMs).toISOString(),
    });
    if (id !== undefined) inserted++;
  }

  setMeta(db, "last_adr_fingerprint", fingerprint);
  return inserted;
}
/**
 * Strip `<file name=...>...</file>` attachment wrappers and `<acp ...>...</acp>` metadata tags
 * from a human user message while preserving the human's actual steering text.
 * Skips subagent task messages (`Act as the ...` / `<subagent_task>` / `worker-brief` attachments)
 * and matches Pi's multi-line `<file name="...">` blocks against line-anchored `^</file>\s*$` so
 * inline prose mentioning `` `</file>` `` never leaks out of a stripped attachment.
 */
export function extractHumanTurnText(raw: string): string {
  const input = String(raw ?? "");
  // Skip subagent task prompts and worker-brief attachment turns completely
  if (/<subagent_task\b/i.test(input)) return "";
  if (/<file\s+name=["'][^"']*worker-brief[^"']*["']/i.test(input)) return "";

  let cleaned = input;
  // 1. Strip Pi multi-line `<file name="...">\n...\n</file>` blocks using line-anchored closing `^</file>\s*$`
  //    so inline `` `</file>` `` mentions inside attached prose cannot prematurely terminate the match!
  cleaned = cleaned.replace(
    /<file\s+name=[^>]*>[ \t]*\r?\n(?:[\s\S]*?\r?\n)?[ \t]*<\/file>[ \t]*(?=\r?\n|$)/gi,
    "\n",
  );
  // 2. Strip single-line `<file name="...">inline body</file>` blocks (no newline inside)
  cleaned = cleaned.replace(/<file\s+name=[^>]*>[^\r\n]*<\/file>/gi, "\n");
  // 3. Strip truncated trailing `<file name=...>` block if closing tag was cut off
  cleaned = cleaned.replace(/<file\s+name=[^>]*>[\s\S]*$/i, "\n");
  // 4. Strip ACP message-ref tags injected by proxy
  cleaned = cleaned.replace(/<acp\b[^>]*>[^<]*<\/acp>/gi, " ");
  const result = cleaned.replace(/\n{3,}/g, "\n\n").trim();
  if (/^Act as the\b/i.test(result)) return "";
  return result;
}

function extractUserMessageText(entry: any): string | undefined {
  if (!entry || typeof entry !== "object") return undefined;
  // Strictly skip extension/custom entries or non-user messages
  if (entry.customType || entry.isSteer || entry.extensionSteer) return undefined;

  let role: unknown;
  let content: unknown;
  if (entry.type === "message" && entry.message && typeof entry.message === "object") {
    if (entry.message.customType || entry.message.isSteer || entry.message.extensionSteer) return undefined;
    role = entry.message.role;
    content = entry.message.content;
  } else if (typeof entry.role === "string") {
    role = entry.role;
    content = entry.content;
  } else {
    return undefined;
  }

  // STRICT Anti-Echo-Chamber: ONLY human `role === "user"`! Never assistant/toolResult/system.
  if (role !== "user") return undefined;

  if (typeof content === "string") return extractHumanTurnText(content);
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block === "string") parts.push(block);
      else if (block && typeof block === "object" && block.type === "text" && typeof block.text === "string") {
        parts.push(block.text);
      }
    }
    return extractHumanTurnText(parts.join("\n"));
  }
  return undefined;
}

function extractTouchedFilesFromAssistantToolCalls(entry: any, repoRoot: string): string[] {
  // Note: we ONLY inspect tool-call file path arguments (NEVER assistant prose!) to pair a preceding
  // human steering message with the files modified while executing that human directive.
  const msg = entry?.type === "message" ? entry.message : entry;
  if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) return [];
  const files: string[] = [];
  for (const block of msg.content) {
    if (!block || typeof block !== "object" || block.type !== "toolCall") continue;
    const name = String(block.name ?? "");
    const args = block.arguments && typeof block.arguments === "object" ? block.arguments : {};
    if (name === "edit" && typeof args.input === "string") {
      for (const m of args.input.matchAll(/^\[([^\]#\n]+)(?:#[0-9A-Fa-f]+)?\]/gm)) {
        const p = normalizeRelFile(repoRoot, m[1]!);
        if (p) files.push(p);
      }
    } else if ((name === "write" || name === "read") && typeof args.path === "string") {
      const p = normalizeRelFile(repoRoot, args.path.split(":")[0]!);
      if (p) files.push(p);
    }
  }
  return files;
}

interface SessionWatermarkRow {
  session_path: string;
  size_bytes: number;
  mtime_ms: number;
  cwd: string;
  ingested_offset: number;
  session_id: string;
}

function readFirstLineBounded(filePath: string): string {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(HEADER_PEEK_BYTES);
    const bytesRead = readSync(fd, buf, 0, HEADER_PEEK_BYTES, 0);
    if (bytesRead <= 0) return "";
    const chunk = buf.subarray(0, bytesRead).toString("utf8");
    const nl = chunk.indexOf("\n");
    return nl >= 0 ? chunk.slice(0, nl) : chunk;
  } catch {
    return "";
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

function readSessionSliceBounded(filePath: string, sizeBytes: number, startOffset: number): { text: string; newOffset: number } {
  if (startOffset >= sizeBytes) return { text: "", newOffset: sizeBytes };
  let fd: number | undefined;
  try {
    const effectiveStart = startOffset > 0
      ? Math.max(startOffset, sizeBytes - MAX_TAIL_READ_BYTES)
      : Math.max(0, sizeBytes - MAX_TAIL_READ_BYTES);
    const length = Math.max(0, sizeBytes - effectiveStart);
    if (length === 0) return { text: "", newOffset: sizeBytes };
    fd = openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(length);
    let totalRead = 0;
    while (totalRead < length) {
      const n = readSync(fd, buf, totalRead, length - totalRead, effectiveStart + totalRead);
      if (n <= 0) break;
      totalRead += n;
    }
    if (totalRead === 0) return { text: "", newOffset: effectiveStart };
    // Clamp strictly to the last 0x0A (`\n`) byte so mid-flush multi-byte UTF-8 characters (`€`)
    // and half-written JSONL lines are NEVER decoded or consumed until newline-terminated!
    const view = buf.subarray(0, totalRead);
    const lastNlIdx = view.lastIndexOf(0x0a);
    if (lastNlIdx < 0) {
      return { text: "", newOffset: effectiveStart };
    }
    const completeSlice = view.subarray(0, lastNlIdx + 1);
    let sliceStart = 0;
    // If we jumped into the middle of a >8MB file, drop the leading partial line in raw bytes
    // BEFORE UTF-8 decoding so split multi-byte characters at the jump boundary are never corrupted!
    if (effectiveStart > 0 && effectiveStart > startOffset) {
      const firstNlIdx = completeSlice.indexOf(0x0a);
      if (firstNlIdx < 0 || firstNlIdx === lastNlIdx) {
        return { text: "", newOffset: effectiveStart + lastNlIdx + 1 };
      }
      sliceStart = firstNlIdx + 1;
    }
    const text = completeSlice.subarray(sliceStart).toString("utf8");
    return { text, newOffset: effectiveStart + lastNlIdx + 1 };
  } catch {
    return { text: "", newOffset: startOffset };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

function collectCandidateSessionFilesStatOnly(
  repoRoot: string,
  sessionsDir: string,
): Array<{ filePath: string; sizeBytes: number; mtimeMs: number }> {
  if (!existsSync(sessionsDir)) return [];
  let canonSessionsRoot: string;
  try {
    const rootStat = lstatSync(sessionsDir);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return [];
    canonSessionsRoot = realpathSync.native(resolve(sessionsDir));
  } catch {
    return [];
  }

  const canonRoot = (() => { try { return canonicalExistingPath(repoRoot); } catch { return resolve(repoRoot); } })();
  const encodedDirName = `--${canonRoot.replace(/^\//, "").replace(/\//g, "-")}--`;
  const dedup = new Map<string, { filePath: string; sizeBytes: number; mtimeMs: number }>();

  const isContainedRegular = (targetPath: string, kind: "dir" | "file"): boolean => {
    try {
      const lst = lstatSync(targetPath);
      if (lst.isSymbolicLink()) return false;
      if (kind === "dir" && !lst.isDirectory()) return false;
      if (kind === "file" && !lst.isFile()) return false;
      const real = realpathSync.native(targetPath);
      return real === canonSessionsRoot || isInsideRoot(canonSessionsRoot, real);
    } catch {
      return false;
    }
  };

  const statDir = (dir: string) => {
    if (dir !== canonSessionsRoot && !isContainedRegular(dir, "dir")) return;
    let entries: Dirent[];
    try { entries = readdirSync(dir, { withFileTypes: true, encoding: "utf8" }); } catch { return; }
    for (const ent of entries) {
      if (ent.isSymbolicLink() || !ent.isFile() || !ent.name.endsWith(".jsonl")) continue;
      const full = join(dir, ent.name);
      if (dedup.has(full)) continue;
      try {
        const lst = lstatSync(full);
        if (lst.isSymbolicLink() || !lst.isFile() || lst.size === 0) continue;
        dedup.set(full, { filePath: full, sizeBytes: lst.size, mtimeMs: lst.mtimeMs });
      } catch {}
    }
  };

  // 1. Direct encoded subdirectory match (fast path in real `~/.pi/agent/sessions/`), strictly rejecting symlinks!
  const exactSubdir = join(canonSessionsRoot, encodedDirName);
  if (existsSync(exactSubdir) && isContainedRegular(exactSubdir, "dir")) {
    statDir(exactSubdir);
  }
  // 2. Direct jsonl files in `sessionsDir` or slug-matching subdirs
  statDir(canonSessionsRoot);
  try {
    const slug = basename(canonRoot).toLowerCase();
    for (const ent of readdirSync(canonSessionsRoot, { withFileTypes: true })) {
      if (ent.isSymbolicLink() || !ent.isDirectory() || ent.name === encodedDirName) continue;
      if (!ent.name.toLowerCase().includes(slug)) continue;
      const sub = join(canonSessionsRoot, ent.name);
      if (!isContainedRegular(sub, "dir")) continue;
      statDir(sub);
    }
  } catch {}

  return [...dedup.values()].sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/**
 * Ingest ONLY human `role === "user"` steering messages from local Pi session JSONL files
 * matching this repo's `cwd`, using persisted `(session_path, size_bytes, mtime_ms, ingested_offset)`
 * watermarks so warm calls do 0 file reads (`<15ms`) and huge transcripts read at most the 8 MB tail.
 * NEVER indexes assistant prose, subagent reports, extension steers, or compress metadata!
 */
function ingestHumanSessions(
  db: DatabaseSync,
  repoRoot: string,
  options: { sessionsDir?: string; env?: Record<string, string | undefined> } = {},
): number {
  const env = options.env ?? process.env;
  const sessionsDir = options.sessionsDir
    ?? (env.PI_CODING_AGENT_DIR ? join(resolve(env.PI_CODING_AGENT_DIR), "sessions") : join(env.HOME || homedir(), ".pi", "agent", "sessions"));

  const allStats = collectCandidateSessionFilesStatOnly(repoRoot, sessionsDir);
  if (allStats.length === 0) return 0;

  const canonRoot = (() => { try { return canonicalExistingPath(repoRoot); } catch { return resolve(repoRoot); } })();
  const watermarkRows = db.prepare(
    "SELECT session_path, size_bytes, mtime_ms, cwd, ingested_offset, session_id FROM session_watermarks",
  ).all() as unknown as SessionWatermarkRow[];
  const watermarks = new Map<string, SessionWatermarkRow>();
  for (const row of watermarkRows) watermarks.set(row.session_path, row);

  const upsertWatermark = db.prepare(`
    INSERT INTO session_watermarks (session_path, size_bytes, mtime_ms, cwd, ingested_offset, session_id)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_path) DO UPDATE SET
      size_bytes = excluded.size_bytes,
      mtime_ms = excluded.mtime_ms,
      cwd = excluded.cwd,
      ingested_offset = excluded.ingested_offset,
      session_id = excluded.session_id
  `);

  let inserted = 0;
  let probedCount = 0;
  let matchedScanned = 0;

  for (const sf of allStats) {
    const mtimeFloor = Math.floor(sf.mtimeMs);
    const wm = watermarks.get(sf.filePath);
    // Fast warm path: identical size + mtime -> skip without opening the file!
    if (wm && wm.size_bytes === sf.sizeBytes && wm.mtime_ms === mtimeFloor) {
      continue;
    }
    if (probedCount >= MAX_SESSION_PROBES_PER_CALL || matchedScanned >= MAX_SESSION_FILES_SCAN) {
      break;
    }
    probedCount++;

    // Determine session `cwd` and `hdr.id` from cached watermark or bounded 4 KB header peek (NEVER full readFileSync!)
    let canonHdr = wm?.cwd ?? "";
    let sessionId = wm?.session_id?.trim() || "";
    if (!canonHdr || !sessionId) {
      const firstLine = readFirstLineBounded(sf.filePath);
      if (firstLine) {
        try {
          const hdr = JSON.parse(firstLine);
          if (hdr?.type === "session" && typeof hdr.id === "string" && hdr.id.trim()) {
            sessionId = hdr.id.trim();
          }
          if (!canonHdr) {
            const hdrCwd = typeof hdr?.cwd === "string" ? resolve(hdr.cwd) : "";
            canonHdr = hdrCwd && existsSync(hdrCwd)
              ? (() => { try { return canonicalExistingPath(hdrCwd); } catch { return hdrCwd; } })()
              : hdrCwd;
          }
        } catch {}
      }
    }
    if (!sessionId) {
      sessionId = basename(sf.filePath, extname(sf.filePath));
    }

    const cwdMatches = Boolean(canonHdr && (canonHdr === canonRoot || canonHdr.startsWith(`${canonRoot}/`)));
    if (!cwdMatches) {
      // Cache non-matching cwd watermark so future warm calls skip this file with 0 I/O
      upsertWatermark.run(sf.filePath, sf.sizeBytes, mtimeFloor, canonHdr, sf.sizeBytes, sessionId);
      continue;
    }

    matchedScanned++;
    const prevOffset = wm && sf.sizeBytes >= wm.ingested_offset ? wm.ingested_offset : 0;
    const { text: raw, newOffset } = readSessionSliceBounded(sf.filePath, sf.sizeBytes, prevOffset);
    if (!raw) {
      upsertWatermark.run(sf.filePath, sf.sizeBytes, mtimeFloor, canonHdr, newOffset, sessionId);
      continue;
    }

    const lines = raw.split("\n").filter(l => l.trim().length > 0);

    interface PendingHumanTurn {
      text: string;
      timestamp: string;
      files: Set<string>;
      symbols: Set<string>;
      commitSha?: string;
      lineIndex: number;
    }

    const turns: PendingHumanTurn[] = [];
    let currentTurn: PendingHumanTurn | undefined;

    for (let i = 0; i < lines.length; i++) {
      let entry: any;
      try { entry = JSON.parse(lines[i]!); } catch { continue; }
      if (entry?.type === "session" && typeof entry.id === "string") {
        sessionId = entry.id;
        continue;
      }

      const userText = extractUserMessageText(entry);
      if (userText !== undefined) {
        const trimmed = userText.trim();
        if (
          trimmed.length >= 18
          && !FORBIDDEN_ECHO_CHAMBER_RE.test(trimmed)
          && !LOW_SIGNAL_USER_RE.test(trimmed)
        ) {
          currentTurn = {
            text: trimmed,
            timestamp: String(entry.timestamp ?? new Date().toISOString()),
            files: new Set(extractFileHintsFromText(trimmed, repoRoot)),
            symbols: new Set(extractSymbolHints(trimmed)),
            commitSha: typeof entry.commitSha === "string" ? entry.commitSha : undefined,
            lineIndex: i,
          };
          turns.push(currentTurn);
        } else {
          currentTurn = undefined;
        }
        continue;
      }

      // Associate files edited during the turn window following the human steer
      if (currentTurn) {
        for (const f of extractTouchedFilesFromAssistantToolCalls(entry, repoRoot)) {
          currentTurn.files.add(f);
        }
      }
    }

    for (const turn of turns) {
      const redactedBody = redactText(turn.text).slice(0, 2000);
      const summary = compactSummary(turn.text);
      if (!summary) continue;
      const hash = createHash("sha256").update(`${sessionId}:${turn.lineIndex}:${redactedBody}`).digest("hex").slice(0, 16);
      const id = insertWhyArc(db, {
        sourceKind: "human_steering",
        authorRole: "user",
        commitSha: turn.commitSha ?? null,
        sessionId,
        sourceKey: `human:${sessionId}:${hash}`,
        files: [...turn.files],
        symbols: [...turn.symbols],
        summary,
        body: redactedBody,
        createdAt: turn.timestamp,
      });
      if (id !== undefined) inserted++;
    }

    upsertWatermark.run(sf.filePath, sf.sizeBytes, mtimeFloor, canonHdr, newOffset, sessionId);
  }

  return inserted;
}

export function recordHumanWhyArc(options: RecordHumanWhyArcOptions): RecordHumanWhyArcResult {
  const repoRoot = resolveRepoRoot(options.cwd);
  const dbPath = intentDbPath(repoRoot, options.env);

  const requestedRole = String(options.authorRole ?? options.role ?? "human").toLowerCase().trim();
  if (
    requestedRole === "assistant"
    || requestedRole === "model"
    || requestedRole === "agent"
    || requestedRole === "system"
    || requestedRole === "tool"
    || requestedRole === "provisional_agent_assumption"
  ) {
    return {
      ok: false,
      dbPath,
      error: `anti_echo_chamber: role '${requestedRole}' is strictly forbidden in intent.sqlite (RoleHumanSteering only).`,
    };
  }

  const rawText = String(options.text ?? "").trim();
  if (!rawText) {
    return { ok: false, dbPath, error: "text must be a non-empty rationale string." };
  }
  if (FORBIDDEN_ECHO_CHAMBER_RE.test(rawText)) {
    return { ok: false, dbPath, error: "anti_echo_chamber: subagent/ACP/extension metadata cannot be stored as human why-arc." };
  }

  const redactedBody = redactText(rawText).slice(0, 2000);
  const summary = compactSummary(rawText);
  const files = [...new Set([
    ...(options.files ?? []).map(f => normalizeRelFile(repoRoot, f)),
    ...extractFileHintsFromText(rawText, repoRoot),
  ])].filter(Boolean);
  const symbols = [...new Set([
    ...(options.symbols ?? []).map(s => String(s).trim()).filter(Boolean),
    ...extractSymbolHints(rawText),
  ])];
  const sourceKind: WhyArcSourceKind = options.sourceKind === "commit_rationale"
    ? "commit_rationale"
    : options.sourceKind === "human_steering"
      ? "human_steering"
      : "manual_record";
  const authorRole: "user" | "git_commit" | "human" = sourceKind === "commit_rationale"
    ? "git_commit"
    : sourceKind === "human_steering"
      ? "user"
      : "human";
  const hash = createHash("sha256")
    .update(`${sourceKind}:${options.commitSha ?? ""}:${files.join(",")}:${symbols.join(",")}:${redactedBody}`)
    .digest("hex")
    .slice(0, 20);

  return withIntentDb(dbPath, db => {
    const id = insertWhyArc(db, {
      sourceKind,
      authorRole,
      commitSha: options.commitSha?.trim() || null,
      sessionId: options.sessionId?.trim() || null,
      sourceKey: `manual:${hash}`,
      files,
      symbols,
      summary,
      body: redactedBody,
      createdAt: new Date().toISOString(),
    });
    return { ok: true, dbPath, id, summary };
  });
}

function getCurrentGitBranch(repoRoot: string): string | undefined {
  try {
    const out = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 1_500,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out && out !== "HEAD" ? out : undefined;
  } catch {
    return undefined;
  }
}

function sanitizeSessionIdForPath(sessionId: string): string {
  const clean = sessionId.replace(/[^A-Za-z0-9_.-]+/g, "_").replace(/^\.+/, "").slice(0, 80);
  return clean || "default";
}

/**
 * Record a provisional agent assumption (`role = 'provisional_agent_assumption'`),
 * strictly segregated from `why_arcs` (`RoleHumanSteering`).
 */
export function recordAgentAssumption(options: RecordAgentAssumptionOptions): RecordAgentAssumptionResult {
  const repoRoot = resolveRepoRoot(options.cwd);
  const dbPath = intentDbPath(repoRoot, options.env);
  const rawAssumption = String(options.assumption ?? "").trim();
  if (!rawAssumption) {
    return { ok: false, dbPath, role: "provisional_agent_assumption", error: "assumption must be a non-empty string." };
  }
  const files = [...new Set([
    ...(options.files ?? []).map(f => normalizeRelFile(repoRoot, f)),
    ...extractFileHintsFromText(rawAssumption, repoRoot),
  ])].filter(Boolean);
  const symbols = [...new Set([
    ...(options.symbols ?? []).map(s => String(s).trim()).filter(Boolean),
    ...extractSymbolHints(rawAssumption),
  ])];
  const branch = options.branch?.trim() || getCurrentGitBranch(repoRoot) || null;
  const sessionId = options.sessionId?.trim() || null;
  const status = options.status === "confirmed" || options.status === "rejected" ? options.status : "open";
  const redactedAssumption = redactText(rawAssumption).slice(0, 1200);
  const redactedAlt = options.alternative ? redactText(String(options.alternative).trim()).slice(0, 600) : null;
  const redactedWitness = options.witness ? redactText(String(options.witness).trim()).slice(0, 600) : null;

  return withIntentDb(dbPath, db => {
    const info = db.prepare(`
      INSERT INTO agent_assumptions
        (role, session_id, branch, files_json, symbols_json, assumption, alternative, witness, status, created_at)
      VALUES ('provisional_agent_assumption', ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      sessionId,
      branch,
      JSON.stringify(files),
      JSON.stringify(symbols),
      redactedAssumption,
      redactedAlt,
      redactedWitness,
      status,
      new Date().toISOString(),
    );
    const id = Number(info.lastInsertRowid);
    let activeTaskFramePath: string | undefined;
    if (sessionId) {
      try {
        const proj = projectIntentTiersFromDb(db, repoRoot, { sessionId, branch: branch ?? undefined, env: options.env });
        activeTaskFramePath = proj.activeTaskFramePath;
      } catch {}
    }
    return {
      ok: true,
      dbPath,
      id,
      role: "provisional_agent_assumption",
      ...(activeTaskFramePath ? { activeTaskFramePath } : {}),
    };
  });
}

export function queryAgentAssumptions(options: {
  cwd: string;
  sessionId?: string;
  status?: "open" | "confirmed" | "rejected";
  limit?: number;
  env?: Record<string, string | undefined>;
}): { ok: boolean; dbPath: string; assumptions: AgentAssumptionRecord[] } {
  const repoRoot = resolveRepoRoot(options.cwd);
  const dbPath = intentDbPath(repoRoot, options.env);
  const limit = Math.max(1, Math.min(50, options.limit ?? 20));
  return withIntentDb(dbPath, db => {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (options.sessionId) {
      clauses.push("session_id = ?");
      params.push(options.sessionId);
    }
    if (options.status) {
      clauses.push("status = ?");
      params.push(options.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = db.prepare(`
      SELECT * FROM agent_assumptions ${where} ORDER BY id DESC LIMIT ?
    `).all(...params, limit) as any[];
    const assumptions: AgentAssumptionRecord[] = rows.map(r => ({
      id: Number(r.id),
      role: "provisional_agent_assumption",
      ...(r.session_id ? { sessionId: String(r.session_id) } : {}),
      ...(r.branch ? { branch: String(r.branch) } : {}),
      files: parseJsonStringArray(r.files_json),
      symbols: parseJsonStringArray(r.symbols_json),
      assumption: String(r.assumption),
      ...(r.alternative ? { alternative: String(r.alternative) } : {}),
      ...(r.witness ? { witness: String(r.witness) } : {}),
      status: r.status === "confirmed" || r.status === "rejected" ? r.status : "open",
      createdAt: String(r.created_at),
    }));
    return { ok: true, dbPath, assumptions };
  });
}

function normalizeTasteKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/`[^`]+`/g, "")
    .replace(/[^a-z0-9\s]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .filter(w => w.length >= 4 && !/^(?:this|that|with|from|into|have|will|should|would|could|when|then|they|them|their|there)$/.test(w))
    .slice(0, 8)
    .join(" ");
}

function projectIntentTiersFromDb(
  db: DatabaseSync,
  repoRoot: string,
  options: { sessionId?: string; branch?: string; env?: Record<string, string | undefined> },
): IntentTierProjectionResult {
  const env = options.env ?? process.env;
  const projectStateDir = externalProjectStateDir(repoRoot, env);
  const founderTastePath = join(projectStateDir, "founder-taste.md");
  const branch = options.branch ?? getCurrentGitBranch(repoRoot) ?? "detached";

  // Tier 1: Tactical Working Frame (`frames/<sessionId>/active-task.md`) — current session/branch ONLY
  let activeTaskFramePath: string | undefined;
  let tacticalCount = 0;
  if (options.sessionId) {
    const safeSess = sanitizeSessionIdForPath(options.sessionId);
    const framesDir = join(navigationStateHome(env), "frames", safeSess);
    mkdirSync(framesDir, { recursive: true, mode: 0o700 });
    activeTaskFramePath = join(framesDir, "active-task.md");

    const sessSteers = db.prepare(`
      SELECT summary, created_at FROM why_arcs
      WHERE session_id = ? AND author_role IN ('user', 'human')
      ORDER BY id DESC LIMIT 12
    `).all(options.sessionId) as Array<{ summary: string; created_at: string }>;
    const sessAssumptions = db.prepare(`
      SELECT assumption, alternative, witness, status FROM agent_assumptions
      WHERE session_id = ? AND status = 'open'
      ORDER BY id DESC LIMIT 8
    `).all(options.sessionId) as Array<{ assumption: string; alternative?: string; witness?: string; status: string }>;

    tacticalCount = sessSteers.length + sessAssumptions.length;
    const taskLines = [
      `# Active Task Frame (session=${safeSess} · branch=${branch})`,
      `<!-- Tier 1 Tactical Working Frame: expires on session/branch close; never bleeds into future sessions -->`,
      "",
      "## Session Steering",
      ...(sessSteers.length > 0
        ? sessSteers.map(s => `- ${redactText(s.summary)}`)
        : ["- (none recorded)"]),
      "",
      "## Open Provisional Agent Assumptions (Not Human Rulings)",
      ...(sessAssumptions.length > 0
        ? sessAssumptions.map(a =>
          `- [provisional_agent_assumption] ${redactText(a.assumption)}${a.alternative ? ` | alt: ${redactText(a.alternative)}` : ""}${a.witness ? ` | witness: ${redactText(a.witness)}` : ""}`)
        : ["- (none open)"]),
      "",
    ];
    writeFileSync(activeTaskFramePath, taskLines.join("\n"), { mode: 0o600 });
  }

  // Tier 3: Evergreen `founder-taste.md` (<= 250 tokens / <= 960 chars)
  // Strict admission: RoleHumanSteering ONLY + zero tactical/migration/shim tokens +
  // either cross-session recurrence (>= 2 distinct sessions) OR explicit universal rule!
  const humanRows = db.prepare(`
    SELECT summary, body, session_id, files_json FROM why_arcs
    WHERE author_role IN ('user', 'human')
    ORDER BY id DESC LIMIT 200
  `).all() as Array<{ summary: string; body: string; session_id: string | null; files_json: string }>;

  const sessionSetByKey = new Map<string, Set<string>>();
  for (const r of humanRows) {
    const key = normalizeTasteKey(r.summary);
    if (!key) continue;
    let set = sessionSetByKey.get(key);
    if (!set) { set = new Set<string>(); sessionSetByKey.set(key, set); }
    if (r.session_id) set.add(r.session_id);
  }

  const admittedRules: string[] = [];
  const seenKeys = new Set<string>();
  for (const r of humanRows) {
    const full = `${r.summary}\n${r.body}`;
    if (TACTICAL_SHIM_TOKEN_RE.test(full)) continue;
    const key = normalizeTasteKey(r.summary);
    if (!key || seenKeys.has(key)) continue;
    const recurred = (sessionSetByKey.get(key)?.size ?? 0) >= 2;
    const isUniversalRule = UNIVERSAL_TASTE_RE.test(r.summary) && parseJsonStringArray(r.files_json).length === 0;
    if (!recurred && !isUniversalRule) continue;
    seenKeys.add(key);
    admittedRules.push(`- ${redactText(r.summary)}`);
    if (admittedRules.length >= 8) break;
  }

  const header = "# Founder Taste (Evergreen Rules — <=250 tok)\n\n";
  let tasteText = header;
  let includedCount = 0;
  for (const rule of admittedRules) {
    if (tasteText.length + rule.length + 1 > FOUNDER_TASTE_MAX_CHARS) break;
    tasteText += `${rule}\n`;
    includedCount++;
  }
  mkdirSync(projectStateDir, { recursive: true, mode: 0o700 });
  writeFileSync(founderTastePath, tasteText, { mode: 0o600 });

  return {
    ...(activeTaskFramePath ? { activeTaskFramePath } : {}),
    founderTastePath,
    tacticalCount,
    tasteRuleCount: includedCount,
    founderTasteTokensEst: Math.ceil(tasteText.length / 4),
  };
}

export function projectIntentTiers(options: {
  cwd: string;
  sessionId?: string;
  branch?: string;
  env?: Record<string, string | undefined>;
}): IntentTierProjectionResult {
  const repoRoot = resolveRepoRoot(options.cwd);
  const dbPath = intentDbPath(repoRoot, options.env);
  return withIntentDb(dbPath, db => projectIntentTiersFromDb(db, repoRoot, options));
}

function buildFtsQuery(terms: string[]): string | undefined {
  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const raw of terms) {
    for (const part of String(raw ?? "").split(/[^A-Za-z0-9_]+/)) {
      const cleaned = part.trim().toLowerCase();
      if (cleaned.length < 2) continue;
      if (/^(?:the|and|for|with|from|that|this|into|src|lib|ts|tsx|js|jsx|py|rs|go|index)$/.test(cleaned)) continue;
      if (!seen.has(cleaned)) {
        seen.add(cleaned);
        tokens.push(`"${cleaned.replace(/"/g, "")}"`);
      }
      if (tokens.length >= 12) break;
    }
    if (tokens.length >= 12) break;
  }
  return tokens.length > 0 ? tokens.join(" OR ") : undefined;
}

function parseJsonStringArray(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function matchesTargetFile(arcFiles: string[], targetRelPath: string | undefined): boolean {
  if (!targetRelPath) return false;
  const norm = targetRelPath.replace(/\\/g, "/").replace(/^\.\//, "");
  return arcFiles.some(f => {
    const nf = f.replace(/\\/g, "/").replace(/^\.\//, "");
    return nf === norm || nf.endsWith(`/${norm}`) || norm.endsWith(`/${nf}`);
  });
}

function matchesTargetSymbol(arc: { symbols: string[]; body: string; summary: string }, symbol: string | undefined): boolean {
  if (!symbol) return false;
  const clean = symbol.trim();
  if (!clean) return false;
  if (arc.symbols.some(s => s === clean)) return true;
  const re = new RegExp(`\\b${clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
  return re.test(arc.summary) || re.test(arc.body);
}

function formatWhyArcLines(arcs: ReadonlyArray<WhyArcRecord>, maxLines = MAX_WHY_LINES): string[] {
  return arcs.slice(0, maxLines).map(arc => {
    const sha7 = arc.commitSha ? arc.commitSha.slice(0, 7) : undefined;
    const tag = arc.sourceKind === "commit_rationale"
      ? `commit ${sha7 ?? "unknown"}`
      : sha7
        ? `human/${sha7}`
        : "human";
    return `[Why-Arc (${tag}): ${redactText(arc.summary)}]`;
  });
}

export function queryHumanWhyArcs(options: QueryHumanWhyArcsOptions): QueryHumanWhyArcsResult {
  const repoRoot = resolveRepoRoot(options.cwd);
  const dbPath = intentDbPath(repoRoot, options.env);
  const limit = Math.max(1, Math.min(5, options.limit ?? MAX_WHY_LINES));
  const minScore = options.minScore ?? DEFAULT_MIN_SCORE;
  const minMargin = options.minMargin ?? DEFAULT_MIN_MARGIN;
  const headOid = getHeadOid(repoRoot);

  return withIntentDb(dbPath, db => {
    let ingestedCommits = 0;
    let ingestedSessions = 0;
    let ingestedAdrs = 0;
    if (!options.skipAutoIngest) {
      ingestedCommits = ingestGitCommitRationales(db, repoRoot, headOid);
      ingestedAdrs = ingestRepoAdrDocs(db, repoRoot);
      const nowMs = Date.now();
      const hasExplicitSessionsDir = Boolean(options.sessionsDir);
      const lastRun = lastSessionIngestAt.get(dbPath) ?? 0;
      const shouldIngestSessions = !options.skipSessionIngest
        && (hasExplicitSessionsDir || nowMs - lastRun >= AMBIENT_SESSION_INGEST_COOLDOWN_MS);
      if (shouldIngestSessions) {
        ingestedSessions = ingestHumanSessions(db, repoRoot, { sessionsDir: options.sessionsDir, env: options.env });
        if (!hasExplicitSessionsDir) lastSessionIngestAt.set(dbPath, nowMs);
      }
    }

    const targetRel = options.path ? normalizeRelFile(repoRoot, options.path) : undefined;
    const targetSymbol = options.symbol?.trim() || undefined;
    const queryText = options.query?.trim() || undefined;

    const queryParts: string[] = [];
    if (queryText) queryParts.push(queryText);
    if (targetSymbol) queryParts.push(targetSymbol);
    if (targetRel) {
      queryParts.push(targetRel);
      queryParts.push(basename(targetRel, extname(targetRel)));
    }
    const ftsQuery = buildFtsQuery(queryParts);

    interface RawRow {
      id: number;
      source_kind: WhyArcSourceKind;
      author_role: "user" | "git_commit" | "human";
      commit_sha: string | null;
      session_id: string | null;
      files_json: string;
      symbols_json: string;
      summary: string;
      body: string;
      created_at: string;
      bm25_rank: number;
    }

    const candidateMap = new Map<number, { row: RawRow; bm25Score: number }>();

    if (ftsQuery) {
      try {
        const rows = db.prepare(`
          SELECT w.*, bm25(why_arcs_fts, 2.0, 1.0, 1.5, 2.0) AS bm25_rank
          FROM why_arcs_fts
          JOIN why_arcs w ON w.id = why_arcs_fts.rowid
          WHERE why_arcs_fts MATCH ?
          ORDER BY bm25_rank ASC
          LIMIT 24
        `).all(ftsQuery) as unknown as RawRow[];
        for (const r of rows) {
          // SQLite FTS5 bm25() returns negative scores where more negative = stronger match;
          // small corpus can yield near-zero values, so use `Math.max(0.15, -bm25_rank)` when matched.
          const rawRank = Number(r.bm25_rank ?? 0);
          const bm25Score = rawRank < 0 ? -rawRank : (rawRank === 0 ? 0.5 : 1 / (1 + rawRank));
          candidateMap.set(r.id, { row: r, bm25Score });
        }
      } catch (ftsErr) {
        const ftsMsg = ftsErr instanceof Error ? ftsErr.message : String(ftsErr ?? "");
        if (/no such table|malformed|not a database|corrupt|database is (?:not open|closed)/i.test(ftsMsg)) {
          throw ftsErr;
        }
        // Ignore FTS parse edge cases; fall back to direct file/symbol scan below
      }
    }

    // Also include direct file/symbol matches so exact targets always get scored
    if (targetRel || targetSymbol) {
      const recentRows = db.prepare(`
        SELECT *, 0.0 AS bm25_rank FROM why_arcs ORDER BY id DESC LIMIT 250
      `).all() as unknown as RawRow[];
      for (const r of recentRows) {
        if (candidateMap.has(r.id)) continue;
        const files = parseJsonStringArray(r.files_json);
        const symbols = parseJsonStringArray(r.symbols_json);
        const fMatch = matchesTargetFile(files, targetRel);
        const sMatch = matchesTargetSymbol({ symbols, body: r.body, summary: r.summary }, targetSymbol);
        if (fMatch || sMatch) {
          candidateMap.set(r.id, { row: r, bm25Score: 0.25 });
        }
      }
    }

    if (candidateMap.size === 0) {
      return {
        ok: true,
        dbPath,
        headOid,
        arcs: [],
        lines: [],
        gatedOut: true,
        gateReason: "no_candidates",
        rejectedNonAncestorCount: 0,
        ingestedCommits,
        ingestedSessions,
        ingestedAdrs,
      };
    }

    // Apply Ancestor Gate (`git merge-base --is-ancestor`), AST-Existence Decay, and compute final confidence scores
    let rejectedNonAncestorCount = 0;
    let decayedSymbolCount = 0;
    const fileContentCache = new Map<string, string | null>();
    const readCodeFileCached = (relFile: string): string | null => {
      if (fileContentCache.has(relFile)) return fileContentCache.get(relFile)!;
      try {
        const abs = resolve(repoRoot, relFile);
        if (!existsSync(abs) || !statSync(abs).isFile()) {
          fileContentCache.set(relFile, null);
          return null;
        }
        const txt = readFileSync(abs, "utf8");
        fileContentCache.set(relFile, txt);
        return txt;
      } catch {
        fileContentCache.set(relFile, null);
        return null;
      }
    };
    const isArcSymbolDecayed = (arcFiles: string[], arcSymbols: string[], preserveRemovedSymbol: boolean): boolean => {
      if (arcFiles.length === 0 || arcSymbols.length === 0) return false;
      const codeFiles = arcFiles.filter(f => DECAY_CODE_EXTS.has(extname(f).toLowerCase()));
      if (codeFiles.length === 0) return false;
      // Check whether at least one anchored symbol still exists in any anchored code file (or targetRel)
      const filesToCheck = targetRel && DECAY_CODE_EXTS.has(extname(targetRel).toLowerCase()) && !codeFiles.includes(targetRel)
        ? [...codeFiles, targetRel]
        : codeFiles;
      let anyFileExists = false;
      for (const rel of filesToCheck) {
        const txt = readCodeFileCached(rel);
        if (txt === null) continue;
        anyFileExists = true;
        // Removal/ban/revert commits intentionally remove the anchored symbol from the file — do not decay them while the file still exists!
        if (preserveRemovedSymbol) return false;
        for (const sym of arcSymbols) {
          const esc = sym.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          if (new RegExp(`\\b${esc}\\b`).test(txt)) return false;
        }
      }
      // If all anchored code files were deleted OR exist without any of the anchored symbols -> decayed!
      return anyFileExists || codeFiles.every(f => readCodeFileCached(f) === null);
    };

    const scored: WhyArcRecord[] = [];
    const QUERY_STOPWORDS = new Set(["the", "and", "for", "with", "from", "that", "this", "what", "why", "how", "does", "use", "uses", "using", "are", "was", "were", "per"]);
    const queryTokens = queryText
      ? [...new Set(
          queryText
            .toLowerCase()
            .replace(/[^a-z0-9_]+/g, " ")
            .split(/\s+/)
            .filter(t => t.length >= 3 && !QUERY_STOPWORDS.has(t)),
        )]
      : [];

    for (const { row, bm25Score } of candidateMap.values()) {
      // STRICT Anti-Echo-Chamber guard even on pre-existing DB rows
      if (row.author_role !== "user" && row.author_role !== "git_commit" && row.author_role !== "human") continue;
      if (FORBIDDEN_ECHO_CHAMBER_RE.test(row.body) || FORBIDDEN_ECHO_CHAMBER_RE.test(row.summary)) continue;

      if (row.commit_sha && headOid) {
        if (!isCommitAncestorOfHead(repoRoot, headOid, row.commit_sha)) {
          rejectedNonAncestorCount++;
          continue;
        }
      }

      const files = parseJsonStringArray(row.files_json);
      const symbols = parseJsonStringArray(row.symbols_json);
      const combinedArcText = `${row.summary}\n${row.body}`;
      const isCommitRationale = row.source_kind === "commit_rationale";
      const hasRemovalBanSignal = REMOVAL_BAN_SIGNAL_RE.test(combinedArcText);
      const hasGenuineRationale = hasRemovalBanSignal || RATIONALE_SIGNAL_RE.test(combinedArcText);
      // Omit unrelated commits that carry zero genuine rationale signal instead of printing pretend history coverage.
      if (isCommitRationale && !hasGenuineRationale) continue;
      if (isArcSymbolDecayed(files, symbols, isCommitRationale && hasRemovalBanSignal)) {
        decayedSymbolCount++;
        continue;
      }
      const exactFileMatch = matchesTargetFile(files, targetRel);
      const exactSymbolMatch = matchesTargetSymbol({ symbols, body: row.body, summary: row.summary }, targetSymbol);

      // For bare file lookups (no symbol or free-text query), never emit commits that did not touch this file.
      if (targetRel && !queryText && !targetSymbol && !exactFileMatch) {
        continue;
      }

      // Compute final score combining FTS5 BM25 + exact file/symbol match bonus
      let score = bm25Score;
      if (exactFileMatch) score += 1.4;
      if (exactSymbolMatch) score += 1.8;
      if (exactFileMatch && isCommitRationale && hasRemovalBanSignal) {
        score += 2.2;
      }
      if (queryTokens.length > 0) {
        const haystack = `${row.summary} ${row.body} ${files.join(" ")} ${symbols.join(" ")}`.toLowerCase();
        let matched = 0;
        for (const tok of queryTokens) {
          if (haystack.includes(tok)) matched++;
        }
        const ratio = matched / queryTokens.length;
        if (ratio >= 0.5) {
          score += ratio * 1.4;
        }
      }

      // Penalize candidates that don't touch the requested file when a specific file was asked without a free-text query
      if (targetRel && !queryText && !exactFileMatch && !exactSymbolMatch) {
        score *= 0.35;
      }

      scored.push({
        id: row.id,
        sourceKind: row.source_kind,
        authorRole: row.author_role,
        commitSha: row.commit_sha ?? undefined,
        sessionId: row.session_id ?? undefined,
        files,
        symbols,
        summary: redactText(row.summary),
        body: redactText(row.body),
        createdAt: row.created_at,
        score: Number(score.toFixed(4)),
        exactFileMatch,
        exactSymbolMatch,
      });
    }

    if (scored.length === 0) {
      return {
        ok: true,
        dbPath,
        headOid,
        arcs: [],
        lines: [],
        gatedOut: true,
        gateReason: rejectedNonAncestorCount > 0
          ? "all_non_ancestor"
          : decayedSymbolCount > 0
            ? "all_symbol_decayed"
            : "no_candidates",
        rejectedNonAncestorCount,
        decayedSymbolCount,
        ingestedCommits,
        ingestedSessions,
        ingestedAdrs,
      };
    }

    scored.sort((a, b) => b.score - a.score || b.id - a.id);

    // Exact file + symbol match bypasses ambiguity margin gate (as long as score >= minScore)
    const exactFileAndSymbol = scored.filter(a => a.exactFileMatch && a.exactSymbolMatch && a.score >= minScore);
    if (exactFileAndSymbol.length > 0) {
      const selected = exactFileAndSymbol.slice(0, limit);
      return {
        ok: true,
        dbPath,
        headOid,
        arcs: selected,
        lines: formatWhyArcLines(selected, limit),
        gatedOut: false,
        rejectedNonAncestorCount,
        decayedSymbolCount,
        ingestedCommits,
        ingestedSessions,
        ingestedAdrs,
      };
    }

    // Confidence gate: top1 >= threshold AND (top1 - top2) >= margin
    const top1 = scored[0]!;
    const top2 = scored[1];
    if (top1.score < minScore) {
      return {
        ok: true,
        dbPath,
        headOid,
        arcs: [],
        lines: [],
        gatedOut: true,
        gateReason: "below_threshold",
        rejectedNonAncestorCount,
        decayedSymbolCount,
        ingestedCommits,
        ingestedSessions,
        ingestedAdrs,
      };
    }
    const top2CorroboratesTop1 = Boolean(
      top2
      && (
        top1.files.some(f => matchesTargetFile(top2.files, f))
        || (top1.sourceKind !== top2.sourceKind && top1.exactFileMatch && top2.exactFileMatch)
      ),
    );
    if (top2 && !top2CorroboratesTop1 && (top1.score - top2.score) < minMargin) {
      return {
        ok: true,
        dbPath,
        headOid,
        arcs: [],
        lines: [],
        gatedOut: true,
        gateReason: "ambiguous_margin",
        rejectedNonAncestorCount,
        decayedSymbolCount,
        ingestedCommits,
        ingestedSessions,
        ingestedAdrs,
      };
    }

    // Select top1 (and top2 only if also strongly matching the exact target file and above threshold)
    const selected: WhyArcRecord[] = [top1];
    if (limit >= 2 && top2 && top2.score >= minScore && ((top2.exactFileMatch && top1.exactFileMatch) || top2CorroboratesTop1)) {
      selected.push(top2);
    }

    return {
      ok: true,
      dbPath,
      headOid,
      arcs: selected.slice(0, limit),
      lines: formatWhyArcLines(selected, limit),
      gatedOut: false,
      rejectedNonAncestorCount,
      decayedSymbolCount,
      ingestedCommits,
      ingestedSessions,
      ingestedAdrs,
    };
  });
}
