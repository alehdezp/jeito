import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import {
  diffPromptSections,
  formatPromptDiff,
  formatPromptStatus,
} from "./prompt-sections.ts";
import {
  ALIGNMENT_CHECK_ENTRY_TYPE,
  DUPLICATE_SPIN_ENTRY_TYPE,
  DUPLICATE_SPIN_REMINDER,
  INPUT_REMINDER,
  INVERT_ENTRY_TYPE,
  REFRESH_ENTRY_TYPE,
  STRATEGIC_IGNITION_ENTRY_TYPE,
  SUBAGENT_VERIFY_ENTRY_TYPE,
  SUBAGENT_VERIFY_MARKER,
  SUBAGENT_VERIFY_REMINDER,
  TOKEN_INTERVAL,
  TWO_STRIKE_INVERT_REMINDER,
  buildReminderCapsule,
  collectSessionMetrics,
  createAlignmentFrictionTracker,
  createDuplicateSpinTracker,
  createTwoStrikeTracker,
  detectSiblingWorktreeDivergence,
  detectStrategicIgnition,
  formatCount,
  isAlignmentCheckEnabled,
  isStrategicIgnitionEnabled,
  isSubagentEvalOrResearchWakeText,
  isToolError,
  latestRefreshBucket,
  reminderSourceHash,
  tokenBucket,
} from "./append-salience.ts";
import {
  COMPLETION_CLAIM_GATE_ENTRY_TYPE,
  COMPLETION_CLAIM_GATE_TAG,
  LAB_UNPROMOTED_TAG,
  PATCH_UNCOMMITTED_TAG,
  createCompletionClaimGate,
  type AssistantMessageLike,
  type CompletionGateEvaluation,
} from "./completion-claim-gate.ts";
import { redactSecretsText } from "../shell/secret-redactor.ts";
import {
  BOUNDARY_REANCHOR_SUBAGENT_THRESHOLD,
  buildBoundaryReanchorCapsule,
  buildInTurnPostCompressRehydration,
  createWorkingSetTracker,
  extractRehydrateTargetsFromCompressEvent,
} from "./rehydrate-and-playbooks.ts";
import {
  HOOK_ARBITER_SYMBOL,
  createHookArbiter,
  getGlobalHookArbiter,
  installGlobalHookArbiter,
} from "./hook-arbiter.ts";
import { SignalRingBuffer } from "./signal-bus.ts";
import {
  STRATEGY_CUSTOM_TYPE,
  createStrategyRuntime,
} from "./strategy-runtime.ts";
import {
  SMART_RECOMMENDER_ENTRY_TYPE,
  createSmartRecommenderEngine,
} from "./smart-recommenders.ts";

// Reminders enter once at Pi's persistent conversation boundary. Rewriting
// the latest user item in each provider request moves the reminder when a new
// user/custom message arrives; changing system instructions invalidates an
// even earlier prefix. Neither mechanism belongs in a payload hook.

export const LENS_ENTRY_TYPE = "harness-partner-lens";
export const POST_COMPRESS_RECALL_ENTRY_TYPE = "harness-post-compress-recall";
export const PARENT_FRAMES_MOUNTED_ENTRY_TYPE = "harness-parent-frames-mounted";
export const HARNESS_NOTE_PREFIX = "[HARNESS-NOTE, NOT USER PROMPT]";
export { HOOK_ARBITER_SYMBOL, SMART_RECOMMENDER_ENTRY_TYPE, STRATEGY_CUSTOM_TYPE };
const POST_COMPRESS_PIN_MAX_BYTES = 1200;
const PARENT_FRAMES_MOUNT_MAX_BYTES = 800;
const ACTIVE_PARENT_MAX_AGE_MS = 6 * 60 * 60 * 1000;

const TOTEM_MARKER = "⟡ Partner — not executor.";

export function partnerMarkerLabel(customType: string): string {
  if (customType === REFRESH_ENTRY_TYPE) return "⟡ Partner refresh";
  if (customType === INVERT_ENTRY_TYPE) return "⟡ 2-strike invert";
  if (customType === DUPLICATE_SPIN_ENTRY_TYPE) return "⟡ Duplicate-spin guard";
  if (customType === COMPLETION_CLAIM_GATE_ENTRY_TYPE) return "⟡ Completion-claim gate";
  if (customType === POST_COMPRESS_RECALL_ENTRY_TYPE) return "⟡ Post-compress frame recall";
  if (customType === PARENT_FRAMES_MOUNTED_ENTRY_TYPE) return "⟡ Parent frames mounted";
  if (customType === STRATEGY_CUSTOM_TYPE) return "⟡ Strategy cue";
  if (customType === STRATEGIC_IGNITION_ENTRY_TYPE) return "⟡ Zoom-out check";
  if (customType === ALIGNMENT_CHECK_ENTRY_TYPE) return "⟡ Alignment check";
  if (customType === SUBAGENT_VERIFY_ENTRY_TYPE) return "⟡ Subagent verify";
  return "⟡ Partner lens";
}

// Bright purple via ANSI bright-magenta; theme palettes have no stable
// "purple" style name. Single line, no padding — Text(label, 0, 0).
const ANSI_BRIGHT_PURPLE = "\x1b[95m";
const ANSI_RESET = "\x1b[0m";

export function partnerMarkerLine(customType: string): string {
  return `${ANSI_BRIGHT_PURPLE}${partnerMarkerLabel(customType)}${ANSI_RESET}`;
}

export function isSteerOrAutomatedWakeText(text: string): boolean {
  const stripped = String(text ?? "").replace(/^\s*<acp\b[^>]*>m\d+<\/acp>\s*/i, "");
  return (
    /^\s*\/steer\b/i.test(stripped) ||
    /^\s*steer:/i.test(stripped) ||
    /^\s*\[T3 Code:\s+the agent in T3 thread\b/i.test(stripped) ||
    /^\s*Sub-agent\s+"[^"]+"\s+(?:completed|failed|cancelled|interrupted|pinged)\b/.test(stripped) ||
    /^\s*Persistent specialist\s+"[^"]+"\s+completed\b/.test(stripped) ||
    /^\s*Delegated task\s+\S+.*\[(?:completed|failed|cancelled)\]/i.test(stripped) ||
    /^\s*Continue from where you left off\.\s+The previous attempt was cut off by a stalled provider stream\b/.test(stripped) ||
    stripped.includes("<subagent_report ") ||
    stripped.trimStart().startsWith(COMPLETION_CLAIM_GATE_TAG) ||
    stripped.trimStart().startsWith(LAB_UNPROMOTED_TAG) ||
    stripped.trimStart().startsWith(PATCH_UNCOMMITTED_TAG) ||
    stripped.trimStart().startsWith("[smart:") ||
    stripped.trimStart().startsWith(SUBAGENT_VERIFY_MARKER) ||
    stripped.trimStart().startsWith(HARNESS_NOTE_PREFIX)
  );
}

function isHarnessCustomType(customType: unknown): boolean {
  if (typeof customType !== "string" || !customType.trim()) return false;
  const ct = customType.trim();
  return (
    ct.startsWith("jeito.")
    || ct.startsWith("jeito-")
    || ct.startsWith("harness-")
    || ct === COMPLETION_CLAIM_GATE_ENTRY_TYPE
    || ct === STRATEGY_CUSTOM_TYPE
  );
}

function labelHarnessNoteMessage(entry: any): void {
  if (!entry || typeof entry !== "object") return;
  const target = entry.message && typeof entry.message === "object" ? entry.message : entry;
  const customType = entry.customType ?? target.customType;
  if (!isHarnessCustomType(customType)) return;
  if (typeof target.content === "string") {
    if (!target.content.trimStart().startsWith(HARNESS_NOTE_PREFIX)) {
      target.content = `${HARNESS_NOTE_PREFIX}\n${target.content}`;
    }
    return;
  }
  if (Array.isArray(target.content)) {
    const firstText = target.content.find((b: any) => b?.type === "text" && typeof b.text === "string");
    if (firstText && !firstText.text.trimStart().startsWith(HARNESS_NOTE_PREFIX)) {
      firstText.text = `${HARNESS_NOTE_PREFIX}\n${firstText.text}`;
    }
  }
}

function isSteerOrHarnessTurnLead(entry: any): boolean {
  if (!entry || typeof entry !== "object") return false;
  const customType = entry.customType ?? entry.message?.customType;
  if (isHarnessCustomType(customType)) return true;
  const role = entry.role ?? entry.message?.role;
  if (role === "custom" || entry.type === "custom_message" || entry.type === "custom") return true;
  const text = extractEntryText(entry);
  return Boolean(text && isSteerOrAutomatedWakeText(text));
}

/**
 * Boundary-only compaction guard (`session_before_compact`):
 * 1. Labels `customType: "jeito.*"` / harness notes `[HARNESS-NOTE, NOT USER PROMPT]`.
 * 2. Strips resolved `customType: "jeito.strategy"` notes right at the compaction boundary.
 * 3. Un-splits steer-led `turnPrefixMessages` so compaction never mis-summarizes a harness steer as the user prompt.
 */
export function guardCompaction(
  preparation: any,
  opts: { isResolvedStrategyMessage?: (msg: any) => boolean } = {},
): { labeled: number; pruned: number; unsplitted: boolean } {
  if (!preparation || typeof preparation !== "object") {
    return { labeled: 0, pruned: 0, unsplitted: false };
  }
  const isResolved = opts.isResolvedStrategyMessage ?? ((m: any) => Boolean(m?.resolved === true || m?.message?.resolved === true));
  let labeled = 0;
  let pruned = 0;

  const cleanList = (arr: any[]): any[] => {
    const kept: any[] = [];
    for (const item of arr) {
      const ct = item?.customType ?? item?.message?.customType;
      if (ct === STRATEGY_CUSTOM_TYPE && isResolved(item)) {
        pruned += 1;
        continue;
      }
      if (isHarnessCustomType(ct)) {
        const before = extractEntryText(item);
        labelHarnessNoteMessage(item);
        const after = extractEntryText(item);
        if (after !== before) labeled += 1;
      }
      kept.push(item);
    }
    return kept;
  };

  if (Array.isArray(preparation.messagesToSummarize)) {
    preparation.messagesToSummarize = cleanList(preparation.messagesToSummarize);
  }
  if (Array.isArray(preparation.turnPrefixMessages)) {
    preparation.turnPrefixMessages = cleanList(preparation.turnPrefixMessages);
  }

  let unsplitted = false;
  if (
    Array.isArray(preparation.turnPrefixMessages)
    && preparation.turnPrefixMessages.length > 0
    && isSteerOrHarnessTurnLead(preparation.turnPrefixMessages[0])
  ) {
    if (!Array.isArray(preparation.messagesToSummarize)) {
      preparation.messagesToSummarize = [];
    }
    preparation.messagesToSummarize.push(...preparation.turnPrefixMessages);
    preparation.turnPrefixMessages = [];
    if ("isSplitTurn" in preparation) {
      preparation.isSplitTurn = false;
    }
    unsplitted = true;
  }

  return { labeled, pruned, unsplitted };
}

export function pruneResolvedStrategyMessages(
  messages: readonly any[],
  isResolved: (msg: any) => boolean,
): { messages: any[]; pruned: number } {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { messages: [], pruned: 0 };
  }
  let pruned = 0;
  const out: any[] = [];
  for (const m of messages) {
    const ct = m?.customType ?? m?.message?.customType;
    if (ct === STRATEGY_CUSTOM_TYPE && isResolved(m)) {
      pruned += 1;
      continue;
    }
    out.push(m);
  }
  return { messages: out, pruned };
}
function isAutomatedBeforeAgentStart(event: any, ctx: any, awaitingGateCorrection: boolean): boolean {
  const ev = event && typeof event === "object" ? event : {};
  const prompt = typeof ev.prompt === "string" ? ev.prompt : undefined;
  if (prompt !== undefined && isSteerOrAutomatedWakeText(prompt)) return true;
  const messageType = typeof ev.messageType === "string" ? ev.messageType.toLowerCase() : "";
  if (messageType && messageType !== "user") return true;
  const msg = ev.message && typeof ev.message === "object" ? ev.message : undefined;
  if (msg) {
    if (typeof msg.customType === "string" && msg.customType.length > 0) return true;
    if (typeof msg.role === "string" && msg.role !== "user") return true;
    if (typeof msg.content === "string" && isSteerOrAutomatedWakeText(msg.content)) return true;
  }
  if (typeof ev.customType === "string" && ev.customType.length > 0) return true;
  if (prompt === undefined || !prompt.trim()) {
    if (awaitingGateCorrection) return true;
    const entries = branchEntries(ctx);
    const lastEntry = entries[entries.length - 1];
    if (
      lastEntry
      && (
        lastEntry.type === "custom"
        || lastEntry.customType === COMPLETION_CLAIM_GATE_ENTRY_TYPE
        || (lastEntry.type === "message" && lastEntry.message?.role !== "user")
      )
    ) {
      return true;
    }
  }
  return false;
}

function isGenuineHumanUserStart(event: any, ctx: any, awaitingGateCorrection: boolean): boolean {
  if (isAutomatedBeforeAgentStart(event, ctx, awaitingGateCorrection)) return false;
  const ev = event && typeof event === "object" ? event : {};
  if (typeof ev.prompt === "string" && ev.prompt.trim().length > 0) return true;
  if (ev.message && typeof ev.message === "object" && ev.message.role === "user") return true;
  return false;
}

function branchEntries(ctx: any): any[] {
  return ctx?.sessionManager?.getBranch?.() ?? ctx?.sessionManager?.getEntries?.() ?? [];
}

function sanitizeFrameSessionKey(raw: string): string {
  return String(raw || "default").replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 64) || "default";
}

function extractEntryText(entry: any): string {
  const content = entry?.message?.content ?? entry?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((b: any) => b?.type === "text" && typeof b.text === "string")
      .map((b: any) => b.text)
      .join("\n");
  }
  return "";
}

export function countCompressedMarkers(entries: any[]): number {
  let count = 0;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "compaction" || entry.customType === "compaction") {
      count++;
      continue;
    }
    const msg = entry.message;
    if (msg?.role === "toolResult") {
      if (!msg?.isError) {
        const isDirectCompress = msg?.toolName === "compress";
        const isTooltapCompress = msg?.toolName === "tools" && (
          msg?.input?.request === "compress"
          || msg?.details?.executedTool === "compress"
        );
        if (isDirectCompress || isTooltapCompress) count++;
      }
      continue;
    }
    if (msg?.role === "user") {
      const content = msg.content;
      const blocks: string[] = typeof content === "string"
        ? [content]
        : Array.isArray(content)
          ? content
            .filter((b: any) => b?.type === "text" && typeof b.text === "string")
            .map((b: any) => b.text)
          : [];
      if (blocks.some((b) => b.trimStart().startsWith("[Compressed conversation section]"))) {
        count++;
      }
    }
  }
  return count;
}

function readParentSessionIdFromJsonlLocal(sessionFile?: string): string | undefined {
  if (!sessionFile || !existsSync(sessionFile)) return undefined;
  let fd: number | undefined;
  try {
    fd = openSync(sessionFile, "r");
    const buf = Buffer.alloc(4096);
    const n = readSync(fd, buf, 0, buf.length, 0);
    if (n <= 0) return undefined;
    const firstLine = buf.subarray(0, n).toString("utf8").split(/\r?\n/, 1)[0]?.trim();
    if (!firstLine) return undefined;
    const parsed = JSON.parse(firstLine);
    const rawParent = parsed?.parentSessionId ?? parsed?.parentSession;
    if (typeof rawParent === "string" && rawParent.trim()) {
      const trimmed = rawParent.trim();
      if (trimmed.endsWith(".jsonl") && existsSync(trimmed)) {
        try {
          const pLine = readFileSync(trimmed, "utf8").split(/\r?\n/, 1)[0]?.trim();
          if (pLine) {
            const pHeader = JSON.parse(pLine);
            if (typeof pHeader?.id === "string" && pHeader.id.trim()) return sanitizeFrameSessionKey(pHeader.id.trim());
          }
        } catch {}
        const base = trimmed.split(/[\\/]/).pop()?.replace(/\.jsonl$/i, "") ?? "";
        const uuidMatch = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(base);
        if (uuidMatch?.[1]) return sanitizeFrameSessionKey(uuidMatch[1]);
        if (base) return sanitizeFrameSessionKey(base);
      }
      return sanitizeFrameSessionKey(trimmed);
    }
  } catch {} finally {
    if (fd !== undefined) try { closeSync(fd); } catch {}
  }
  return undefined;
}

function isVerifiedChildForGuidepin(ctx?: any, registeredTools?: unknown): boolean {
  if (
    Boolean(process.env.JEITO_PARENT_SESSION_ID?.trim())
    || Boolean(process.env.HERDR_AGENT_ID?.trim())
    || Boolean(process.env.PI_SUBAGENT_ID?.trim())
  ) {
    return true;
  }
  if (typeof ctx?.parentSessionId === "string" && ctx.parentSessionId.trim()) return true;
  if (ctx?.isSubagent === true) return true;
  const sessionFile = ctx?.sessionManager?.getSessionFile?.();
  if (typeof sessionFile === "string" && sessionFile.trim() && readParentSessionIdFromJsonlLocal(sessionFile)) {
    return true;
  }
  const sources: unknown[] = [
    registeredTools,
    ctx?.registeredTools,
    ctx?.tools,
    typeof ctx?.getAllTools === "function" ? (() => { try { return ctx.getAllTools(); } catch { return undefined; } })() : undefined,
    typeof ctx?.getActiveTools === "function" ? (() => { try { return ctx.getActiveTools(); } catch { return undefined; } })() : undefined,
    typeof ctx?.pi?.getAllTools === "function" ? (() => { try { return ctx.pi.getAllTools(); } catch { return undefined; } })() : undefined,
  ];
  for (const src of sources) {
    if (!src) continue;
    if (Array.isArray(src)) {
      for (const item of src) {
        const name = typeof item === "string" ? item : (item && typeof item === "object" ? (item as any).name : undefined);
        if (name === "caller_ping" || name === "subagent_done") return true;
      }
    } else if (src instanceof Set || src instanceof Map) {
      if (src.has("caller_ping") || src.has("subagent_done")) return true;
    } else if (typeof src === "object") {
      if ("caller_ping" in (src as Record<string, unknown>) || "subagent_done" in (src as Record<string, unknown>)) return true;
    }
  }
  return false;
}

function isPidAliveLocal(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}

function hashPointerKeyLocal(val: string): string {
  return createHash("sha256").update(val).digest("hex").slice(0, 16);
}

function resolveGitCommonDirLocal(cwd: string): string | undefined {
  try {
    const out = execFileSync("git", ["rev-parse", "--git-common-dir"], {
      cwd,
      encoding: "utf8",
      timeout: 500,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!out) return undefined;
    const resolved = isAbsolute(out) ? out : resolve(cwd, out);
    try { return realpathSync(resolved); } catch { return resolved; }
  } catch {
    return undefined;
  }
}

function resolveMountedParentSessionId(
  ctx: any,
  stateHome: string,
  registeredTools?: unknown,
): string | undefined {
  if (!isVerifiedChildForGuidepin(ctx, registeredTools)) return undefined;
  const rawSelf = ctx?.sessionManager?.getSessionId?.();
  const selfClean = typeof rawSelf === "string" && rawSelf.trim() ? sanitizeFrameSessionKey(rawSelf) : "";
  const validate = (raw?: string): string | undefined => {
    if (!raw || !raw.trim()) return undefined;
    const clean = sanitizeFrameSessionKey(raw.trim());
    if (!clean || clean === selfClean) return undefined;
    return clean;
  };

  const explicit = validate(ctx?.parentSessionId);
  if (explicit) return explicit;
  const fromEnv = validate(process.env.JEITO_PARENT_SESSION_ID);
  if (fromEnv) return fromEnv;

  // Check child's own frames.sqlite meta table if already recorded
  if (selfClean) {
    const selfDbPath = join(stateHome, "frames", selfClean, "frames.sqlite");
    if (existsSync(selfDbPath)) {
      let selfDb: DatabaseSync | undefined;
      try {
        selfDb = new DatabaseSync(selfDbPath, { readOnly: true });
        try { selfDb.exec("PRAGMA busy_timeout = 5000;"); } catch {}
        const row = selfDb.prepare("SELECT value FROM meta WHERE key = 'parentSessionId'").get() as { value?: string } | undefined;
        const fromMeta = validate(row?.value);
        if (fromMeta) return fromMeta;
      } catch {} finally {
        if (selfDb) try { selfDb.close(); } catch {}
      }
    }
  }

  const sessionFile = ctx?.sessionManager?.getSessionFile?.();
  if (typeof sessionFile === "string" && sessionFile.trim()) {
    const fromJsonl = validate(readParentSessionIdFromJsonlLocal(sessionFile));
    if (fromJsonl) return fromJsonl;
  }

  const cwd = typeof ctx?.cwd === "string" && ctx.cwd.trim() ? ctx.cwd.trim() : undefined;
  if (cwd) {
    const ptrDir = join(stateHome, "frames", "active-parents");
    if (existsSync(ptrDir)) {
      let canonicalCwd = resolve(cwd);
      try { canonicalCwd = realpathSync(cwd); } catch {}
      const gitCommon = resolveGitCommonDirLocal(canonicalCwd);
      const candidates = [join(ptrDir, `${hashPointerKeyLocal(canonicalCwd)}.json`)];
      if (gitCommon) candidates.push(join(ptrDir, `${hashPointerKeyLocal(gitCommon)}.json`));
      for (const f of candidates) {
        if (!existsSync(f)) continue;
        try {
          const parsed = JSON.parse(readFileSync(f, "utf8")) as { sessionId?: string; pid?: number; updatedAt?: number };
          const cand = validate(parsed?.sessionId);
          if (!cand) continue;
          const dbPath = join(stateHome, "frames", cand, "frames.sqlite");
          if (!existsSync(dbPath)) continue;
          const recent = typeof parsed.updatedAt === "number" && (Date.now() - parsed.updatedAt) < ACTIVE_PARENT_MAX_AGE_MS;
          if (!isPidAliveLocal(parsed.pid) || !recent) continue;
          return cand;
        } catch {}
      }
    }
  }
  return undefined;
}

export function buildParentFramesMountedNotice(
  ctx: any,
  opts: { stateHome?: string; maxBytes?: number; registeredTools?: unknown } = {},
): string {
  const stateHome = opts.stateHome?.trim()
    || process.env.JEITO_NAVIGATION_HOME?.trim()
    || join(homedir(), ".pi", "navigation");
  const parentId = resolveMountedParentSessionId(ctx, stateHome, opts.registeredTools);
  if (!parentId) return "";

  const parentDbPath = join(stateHome, "frames", parentId, "frames.sqlite");
  if (!existsSync(parentDbPath)) return "";

  const maxBytes = Math.max(256, Math.min(PARENT_FRAMES_MOUNT_MAX_BYTES, Math.floor(Number(opts.maxBytes) || PARENT_FRAMES_MOUNT_MAX_BYTES)));
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(parentDbPath, { readOnly: true });
    try { db.exec("PRAGMA busy_timeout = 5000;"); } catch {}

    const webAndEvRows = db.prepare(`
      SELECT canonical_id, tool, preview, meta_json
      FROM frames
      WHERE storage != 'tombstone'
        AND (canonical_id LIKE 'web:%' OR canonical_id LIKE 'ev_%')
      ORDER BY created_ms DESC, rowid DESC
      LIMIT 6
    `).all() as Array<{ canonical_id: string; tool: string | null; preview: string; meta_json: string }>;

    const pinRows = db.prepare(`
      SELECT kind, frame_id, summary
      FROM pins
      ORDER BY CASE WHEN kind IN ('ruling', 'dead_end', 'invariant', 'note') THEN 0 ELSE 1 END, created_at DESC, id DESC
      LIMIT 6
    `).all() as Array<{ kind: string; frame_id: string | null; summary: string }>;

    if (webAndEvRows.length === 0 && pinRows.length === 0) return "";

    const header = '[Parent Frames Mounted — query in 0ms via frames.get("parent:<id>") or frames.search("<term>")]';
    const lines: string[] = [header];
    let usedBytes = Buffer.byteLength(header, "utf8");
    const seenFrameIds = new Set<string>();
    let itemCount = 0;

    const pushLine = (row: string): boolean => {
      if (itemCount >= 6) return false;
      const rowBytes = Buffer.byteLength(row, "utf8") + 1;
      if (usedBytes + rowBytes > maxBytes) return false;
      lines.push(row);
      usedBytes += rowBytes;
      itemCount++;
      return true;
    };

    // Prioritize parent web:* URLs and ev_* spills so children never re-fetch URLs the parent already fetched
    for (const r of webAndEvRows) {
      if (itemCount >= 6) break;
      let label = "";
      try {
        const meta = JSON.parse(r.meta_json) as { label?: string };
        if (typeof meta?.label === "string" && meta.label.trim()) label = meta.label.trim();
      } catch {}
      const rawDesc = redactSecretsText(label || String(r.preview ?? "")).replace(/\s+/g, " ").trim();
      const shortDesc = rawDesc.length > 80 ? `${rawDesc.slice(0, 77)}...` : rawDesc;
      const handle = r.canonical_id.startsWith("ev_") ? r.canonical_id : `parent:${r.canonical_id}`;
      const kindTag = r.canonical_id.startsWith("web:") ? "web_fetch" : "spill";
      if (!pushLine(`- ${handle} (${kindTag}): ${shortDesc}`)) break;
      seenFrameIds.add(r.canonical_id);
    }

    for (const p of pinRows) {
      if (itemCount >= 6) break;
      if (p.frame_id && seenFrameIds.has(p.frame_id)) continue;
      const exposedId = p.frame_id
        ? (p.frame_id.startsWith("ev_") ? p.frame_id : `parent:${p.frame_id}`)
        : undefined;
      const tag = exposedId ? `[${p.kind} ${exposedId}]` : `[${p.kind}]`;
      const cleanSummary = redactSecretsText(String(p.summary ?? "")).replace(/\s+/g, " ").trim();
      const shortSummary = cleanSummary.length > 84 ? `${cleanSummary.slice(0, 81)}...` : cleanSummary;
      if (!pushLine(`- ${tag} ${shortSummary}`)) break;
      if (p.frame_id) seenFrameIds.add(p.frame_id);
    }

    if (lines.length <= 1) return "";
    let block = lines.join("\n");
    while (Buffer.byteLength(block, "utf8") > maxBytes && block.length > 0) {
      block = block.slice(0, -1);
    }
    return block;
  } catch {
    return "";
  } finally {
    if (db) try { db.close(); } catch {}
  }
}

export function buildPostCompressPinBlock(
  ctx: any,
  opts: { stateHome?: string; maxBytes?: number } = {},
): string {
  const sessionId = ctx?.sessionManager?.getSessionId?.();
  if (typeof sessionId !== "string" || !sessionId.trim()) return "";
  const stateHome = opts.stateHome?.trim()
    || process.env.JEITO_NAVIGATION_HOME?.trim()
    || join(homedir(), ".pi", "navigation");
  const dbPath = join(stateHome, "frames", sanitizeFrameSessionKey(sessionId), "frames.sqlite");
  if (!existsSync(dbPath)) return "";

  const maxBytes = Math.max(256, Math.min(POST_COMPRESS_PIN_MAX_BYTES, Math.floor(Number(opts.maxBytes) || POST_COMPRESS_PIN_MAX_BYTES)));
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    try { db.exec("PRAGMA busy_timeout = 5000;"); } catch {}

    const pinRows = db.prepare(`
      SELECT kind, frame_id, summary
      FROM pins
      ORDER BY CASE WHEN kind IN ('ruling', 'dead_end', 'invariant', 'note') THEN 0 ELSE 1 END, created_at DESC, id DESC
      LIMIT 8
    `).all() as Array<{ kind: string; frame_id: string | null; summary: string }>;

    const frameRows = db.prepare(`
      SELECT canonical_id, tool
      FROM frames
      WHERE storage != 'tombstone'
        AND (canonical_id LIKE 'ev_%' OR canonical_id LIKE 'web:%' OR canonical_id LIKE 'sa:%' OR canonical_id LIKE 'tool:%')
      ORDER BY created_ms DESC, rowid DESC
      LIMIT 8
    `).all() as Array<{ canonical_id: string; tool: string | null }>;

    const promptRows = db.prepare(`
      SELECT canonical_id, preview
      FROM frames
      WHERE storage != 'tombstone'
        AND canonical_id LIKE 'prompt:%'
      ORDER BY created_ms DESC, rowid DESC
      LIMIT 2
    `).all() as Array<{ canonical_id: string; preview: string }>;

    if (pinRows.length === 0 && frameRows.length === 0 && promptRows.length === 0) return "";

    const header = '[Post-Compress Frame Recall — frames.search("<term>") queries all pre-compress outputs in <2ms]';
    const lines: string[] = [header];
    let usedBytes = Buffer.byteLength(header, "utf8");

    const handles = frameRows.map((r) => (r.tool && r.canonical_id.startsWith("tool:") ? `${r.canonical_id}(${r.tool})` : r.canonical_id));
    const handlesLine = handles.length > 0 ? `Frames: ${handles.join(" · ")}` : "";
    const handlesReserve = handlesLine ? Buffer.byteLength(handlesLine, "utf8") + 1 : 0;

    for (const p of pinRows) {
      const tag = p.frame_id ? `[${p.kind} ${p.frame_id}]` : `[${p.kind}]`;
      const cleanSummary = redactSecretsText(String(p.summary ?? "")).replace(/\s+/g, " ").trim();
      const shortSummary = cleanSummary.length > 105 ? `${cleanSummary.slice(0, 102)}...` : cleanSummary;
      const row = `- ${tag} ${shortSummary}`;
      const rowBytes = Buffer.byteLength(row, "utf8") + 1;
      if (usedBytes + rowBytes + handlesReserve > maxBytes) break;
      lines.push(row);
      usedBytes += rowBytes;
    }

    for (const pr of promptRows) {
      const cleanPrompt = redactSecretsText(String(pr.preview ?? "")).replace(/\s+/g, " ").trim();
      if (!cleanPrompt) continue;
      const shortPrompt = cleanPrompt.length > 90 ? `${cleanPrompt.slice(0, 87)}...` : cleanPrompt;
      const row = `- [prompt ${pr.canonical_id}] ${shortPrompt}`;
      const rowBytes = Buffer.byteLength(row, "utf8") + 1;
      if (usedBytes + rowBytes + handlesReserve > maxBytes) break;
      lines.push(row);
      usedBytes += rowBytes;
    }

    if (handlesLine && usedBytes + handlesReserve <= maxBytes) {
      lines.push(handlesLine);
    }
    let block = lines.join("\n");
    while (Buffer.byteLength(block, "utf8") > maxBytes && block.length > 0) {
      block = block.slice(0, -1);
    }
    return block;
  } catch {
    return "";
  } finally {
    if (db) try { db.close(); } catch {}
  }
}

export function isPerTurnTotemEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.JEITO_PER_TURN_TOTEM === "1";
}

export function isPeriodicRefreshEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.JEITO_PERIODIC_REFRESH === "1";
}

export function resolveAgentDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.PI_CODING_AGENT_DIR?.trim();
  return configured ? resolve(configured) : join(homedir(), ".pi", "agent");
}

export function resolveUpstreamAppendPath(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../../config/APPEND_SYSTEM.md");
}

export function resolveActiveAppendPath(cwd?: string, env: NodeJS.ProcessEnv = process.env): string {
  if (typeof cwd === "string" && cwd.trim()) {
    const projectLocal = join(resolve(cwd), ".pi", "APPEND_SYSTEM.md");
    if (existsSync(projectLocal)) return projectLocal;
  }
  return join(resolveAgentDir(env), "APPEND_SYSTEM.md");
}

function atomicWriteFile(targetPath: string, content: string, mode?: number): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  writeFileSync(tmpPath, content, mode !== undefined ? { encoding: "utf8", mode } : "utf8");
  renameSync(tmpPath, targetPath);
}

function statPromptFile(filePath: string): { exists: boolean; mtimeMs: number; size: number } {
  try {
    const st = statSync(filePath);
    return { exists: true, mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return { exists: false, mtimeMs: -1, size: -1 };
  }
}

export default function promptRuntime(pi: ExtensionAPI) {
  const renderMarker = (entry: any, _view: any, _theme: any) => {
    // Bright purple, single line, zero padding.
    return new Text(partnerMarkerLine(entry?.customType ?? ""), 0, 0);
  };
  pi.registerEntryRenderer(LENS_ENTRY_TYPE, renderMarker as never);
  pi.registerEntryRenderer(REFRESH_ENTRY_TYPE, renderMarker as never);
  pi.registerEntryRenderer(INVERT_ENTRY_TYPE, renderMarker as never);
  pi.registerEntryRenderer(DUPLICATE_SPIN_ENTRY_TYPE, renderMarker as never);
  pi.registerEntryRenderer(COMPLETION_CLAIM_GATE_ENTRY_TYPE, renderMarker as never);
  pi.registerEntryRenderer(POST_COMPRESS_RECALL_ENTRY_TYPE, renderMarker as never);
  pi.registerEntryRenderer(PARENT_FRAMES_MOUNTED_ENTRY_TYPE, renderMarker as never);
  pi.registerEntryRenderer(STRATEGY_CUSTOM_TYPE, renderMarker as never);
  pi.registerEntryRenderer(STRATEGIC_IGNITION_ENTRY_TYPE, renderMarker as never);
  pi.registerEntryRenderer(ALIGNMENT_CHECK_ENTRY_TYPE, renderMarker as never);
  pi.registerEntryRenderer(SUBAGENT_VERIFY_ENTRY_TYPE, renderMarker as never);

  const tracker = createTwoStrikeTracker();
  const spinTracker = createDuplicateSpinTracker();
  const alignmentTracker = createAlignmentFrictionTracker();
  const completionGate = createCompletionClaimGate();
  const workingSetTracker = createWorkingSetTracker();
  const hookArbiter = getGlobalHookArbiter() ?? installGlobalHookArbiter(createHookArbiter());
  const signalBus = new SignalRingBuffer();
  const strategyRuntime = createStrategyRuntime();
  const smartRecommenders = createSmartRecommenderEngine();
  let isCompacting = false;
  let pendingPostCompressRecall = false;
  let lastObservedCompressedMarkers = 0;
  let inTurnRehydratedCompressCount = 0;
  let emittedParentMountNotice = false;
  let emittedWorktreeSightNotice = false;
  let nudgedForUserTurn = false;
  let emittedSubagentVerifyForTurn = false;
  let beforeSettleHandledForRun = false;
  let pendingPrefixResetPrune = false;
  let lastObservedModelId: string | undefined;
  let pendingCompletionNudge: {
    evaluation: CompletionGateEvaluation;
    assistantTimestamp?: number;
  } | null = null;
  let startupPromptSnapshot: { path: string; exists: boolean; mtimeMs: number; size: number } | null = null;
  let hotReloadCache: { path: string; mtimeMs: number; size: number; text: string } | null = null;

  (globalThis as any).__jeitoTaskPhase = () => {
    const snap = completionGate.getStateSnapshot();
    if (snap.unresolvedFailedTestFiles.length > 0) return "mid-debug";
    if (snap.unverifiedFiles.length > 0) return "mid-edit";
    return "boundary";
  };
  pi.on("session_start", async (_event, ctx) => {
    const activePath = resolveActiveAppendPath(ctx?.cwd);
    startupPromptSnapshot = { path: activePath, ...statPromptFile(activePath) };
    hotReloadCache = null;
    if (typeof ctx?.cwd === "string" && ctx.cwd.trim()) {
      tracker.configure({ cwd: ctx.cwd });
    }
    completionGate.reset();
    workingSetTracker.reset();
    hookArbiter.reset(ctx?.sessionManager?.getSessionId?.());
    signalBus.reset();
    strategyRuntime.resetSession();
    alignmentTracker.reset();
    nudgedForUserTurn = false;
    beforeSettleHandledForRun = false;
    pendingPrefixResetPrune = false;
    lastObservedModelId = typeof ctx?.model?.id === "string" ? ctx.model.id : undefined;
    isCompacting = false;
    pendingPostCompressRecall = false;
    inTurnRehydratedCompressCount = 0;
    const initialEntries = branchEntries(ctx);
    alignmentTracker.restoreFromBranchEntries(initialEntries, isSteerOrAutomatedWakeText);
    lastObservedCompressedMarkers = countCompressedMarkers(initialEntries);
    emittedParentMountNotice = initialEntries.some((e) => e?.customType === PARENT_FRAMES_MOUNTED_ENTRY_TYPE);
    emittedWorktreeSightNotice = initialEntries.some((e) => e?.type === "message" && e.message?.role === "assistant");
    pendingCompletionNudge = null;
    try {
      const agentDir = resolveAgentDir();
      const hostAppendPath = join(agentDir, "APPEND_SYSTEM.md");
      const upstreamPath = resolveUpstreamAppendPath();
      if (!existsSync(hostAppendPath) || !existsSync(upstreamPath)) return;

      const upstreamMd = readFileSync(upstreamPath, "utf8");
      const userMd = readFileSync(hostAppendPath, "utf8");
      const diff = diffPromptSections(upstreamMd, userMd);
      if (!diff.hasUpstreamChanges) return;

      const seenPath = join(agentDir, "state", "guidepin-prompt-seen.json");
      let lastSeenRev: string | undefined;
      try {
        if (existsSync(seenPath)) {
          const parsed = JSON.parse(readFileSync(seenPath, "utf8"));
          if (parsed && typeof parsed.lastSeenRev === "string") {
            lastSeenRev = parsed.lastSeenRev;
          }
        }
      } catch {
        // Treat unreadable/corrupt state as unseen and replace atomically below.
      }

      if (lastSeenRev !== diff.upstreamRev) {
        atomicWriteFile(
          seenPath,
          `${JSON.stringify({ lastSeenRev: diff.upstreamRev, seenAt: new Date().toISOString() }, null, 2)}\n`,
          0o600,
        );
        ctx?.ui?.notify?.(
          `⟡ jeito APPEND_SYSTEM.md updated (rev ${diff.upstreamRev} · sections: ${diff.changedIds.join(", ")}). Run /prompt diff or ask your agent to adapt ~/.pi/agent/APPEND_SYSTEM.md if wanted — this notice won't repeat.`,
          "info",
        );
      }
    } catch {
      // Prompt update inspection must never block session startup.
    }
  });

  if (typeof (pi as any).registerCommand === "function") {
    (pi as any).registerCommand("prompt", {
      description: "Inspect, diff, or edit APPEND_SYSTEM.md sections against upstream jeito",
      handler: async (args: string, ctx: any) => {
        const sub = String(args ?? "").trim().split(/\s+/)[0]?.toLowerCase() || "status";
        const activePath = resolveActiveAppendPath(ctx?.cwd);
        const upstreamPath = resolveUpstreamAppendPath();
        const exists = existsSync(activePath);
        const upstreamMd = existsSync(upstreamPath) ? readFileSync(upstreamPath, "utf8") : "";
        const userMd = exists ? readFileSync(activePath, "utf8") : "";

        if (sub === "status") {
          const diff = diffPromptSections(upstreamMd, userMd);
          const message = formatPromptStatus({ activePath, exists, diff });
          ctx?.ui?.notify?.(message, "info");
          return { subcommand: "status", activePath, upstreamPath, exists, diff, message };
        }

        if (sub === "diff") {
          const diff = diffPromptSections(upstreamMd, userMd);
          const message = formatPromptDiff(diff, activePath);
          ctx?.ui?.notify?.(message, "info");
          return { subcommand: "diff", activePath, upstreamPath, exists, diff, message };
        }

        if (sub === "edit") {
          const current = exists ? userMd : upstreamMd;
          if (ctx?.hasUI && typeof ctx?.ui?.editor === "function") {
            const edited = await ctx.ui.editor("APPEND_SYSTEM.md", current);
            if (typeof edited === "string" && (edited !== current || !exists)) {
              atomicWriteFile(activePath, edited, 0o644);
              const message = `Saved ${activePath}. Changes apply on the next message.`;
              ctx?.ui?.notify?.(message, "info");
              return { subcommand: "edit", saved: true, activePath, message };
            }
            const message = `No changes saved to ${activePath}.`;
            ctx?.ui?.notify?.(message, "info");
            return { subcommand: "edit", saved: false, activePath, message };
          }
          const message = `Edit APPEND_SYSTEM.md directly: ${activePath}`;
          ctx?.ui?.notify?.(message, "info");
          return { subcommand: "edit", saved: false, interactive: false, activePath, message };
        }

        const usage = "Usage: /prompt [status | diff | edit]";
        ctx?.ui?.notify?.(usage, "warning");
        return { subcommand: sub, error: usage };
      },
    });
  }

  pi.on("before_agent_start", async (event, ctx) => {
    // Next-message hot-reload: zero cache churn unless active APPEND_SYSTEM.md path/state changed since startup.
    try {
      const activePath = resolveActiveAppendPath(ctx?.cwd);
      const current = statPromptFile(activePath);
      if (!startupPromptSnapshot) {
        startupPromptSnapshot = { path: activePath, ...current };
        hotReloadCache = null;
      } else {
        const pathChanged = startupPromptSnapshot.path !== activePath;
        const stateChanged = (
          pathChanged
          || current.exists !== startupPromptSnapshot.exists
          || (
            current.exists
            && (
              current.mtimeMs !== startupPromptSnapshot.mtimeMs
              || current.size !== startupPromptSnapshot.size
            )
          )
        );
        if (stateChanged) {
          const sysOpts = (event as unknown as { systemPromptOptions?: { appendSystemPrompt?: string } })?.systemPromptOptions;
          if (sysOpts && typeof sysOpts === "object" && !Array.isArray(sysOpts)) {
            if (!current.exists) {
              hotReloadCache = null;
              sysOpts.appendSystemPrompt = "";
            } else {
              if (
                !hotReloadCache
                || hotReloadCache.path !== activePath
                || hotReloadCache.mtimeMs !== current.mtimeMs
                || hotReloadCache.size !== current.size
              ) {
                hotReloadCache = {
                  path: activePath,
                  mtimeMs: current.mtimeMs,
                  size: current.size,
                  text: readFileSync(activePath, "utf8"),
                };
              }
              sysOpts.appendSystemPrompt = hotReloadCache.text;
            }
          }
        }
      }
    } catch {
      // Hot-reload filesystem errors must never break an agent turn.
    }

    const parts: string[] = [];
    const prompt = typeof (event as { prompt?: unknown }).prompt === "string"
      ? (event as { prompt: string }).prompt
      : "";
    if (typeof ctx?.cwd === "string" && ctx.cwd.trim()) {
      tracker.configure({ cwd: ctx.cwd });
    }
    const isAutoOrSteer = isAutomatedBeforeAgentStart(event, ctx, nudgedForUserTurn);
    const isGenuineUserTurn = isGenuineHumanUserStart(event, ctx, nudgedForUserTurn);
    if (isGenuineUserTurn) {
      // Never wipe fault-line history on human replies — preserve cross-turn cluster churn state.
      tracker.observeUserTurn(prompt);
      spinTracker.reset();
      completionGate.reset();
      hookArbiter.onUserTurn(ctx?.sessionManager?.getSessionId?.());
      signalBus.observeUserTurn(prompt);
      nudgedForUserTurn = false;
      emittedSubagentVerifyForTurn = false;
      beforeSettleHandledForRun = false;
      pendingCompletionNudge = null;
    }
    const curModelId = typeof (ctx as any)?.model?.id === "string" ? String((ctx as any).model.id) : undefined;
    if (curModelId && lastObservedModelId && curModelId !== lastObservedModelId) {
      pendingPrefixResetPrune = true;
    }
    if (curModelId) lastObservedModelId = curModelId;
    const addLens = isPerTurnTotemEnabled() && !isAutoOrSteer && !prompt.includes(TOTEM_MARKER);
    if (addLens) parts.push(INPUT_REMINDER);
    const strategicIgnition =
      isGenuineUserTurn && !isAutoOrSteer && isStrategicIgnitionEnabled()
        ? detectStrategicIgnition(prompt, { modelId: curModelId })
        : undefined;
    if (strategicIgnition) parts.push(strategicIgnition.cue);
    if (isGenuineUserTurn && !isAutoOrSteer && !emittedWorktreeSightNotice) {
      emittedWorktreeSightNotice = true;
      if (process.env.JEITO_WORKTREE_SIGHT !== "0") {
        const wtSight = detectSiblingWorktreeDivergence(ctx?.cwd);
        if (wtSight) parts.push(wtSight);
      }
    }
    const alignmentCheck =
      isGenuineUserTurn && !isAutoOrSteer && isAlignmentCheckEnabled()
        ? alignmentTracker.observeUserTurn(prompt)
        : undefined;
    if (alignmentCheck) parts.push(alignmentCheck.cue);
    const isChildSession = isVerifiedChildForGuidepin(ctx, typeof (pi as any).getAllTools === "function" ? (pi as any).getAllTools() : undefined);
    if (!isChildSession && !emittedSubagentVerifyForTurn && isSubagentEvalOrResearchWakeText(prompt)) {
      emittedSubagentVerifyForTurn = true;
      let originMissionLine = "";
      let latestHumanLine = "";
      let replyHandleLine = "";
      let byteDeltaLine = "";
      try {
        const cleanHumanPrompt = (raw: string): string => {
          const noAcp = raw.replace(/<acp\b[^>]*>m\d+<\/acp>\s*/gi, "").trim();
          const openCit = noAcp.indexOf("<assistant_citations>");
          if (openCit < 0) return noAcp.replace(/\s+/g, " ").trim();
          const before = noAcp.slice(0, openCit).replace(/\[assistant-quote-\d+\]/g, "").replace(/\s+/g, " ").trim();
          const inner = noAcp.slice(openCit + "<assistant_citations>".length);
          const bs = inner.indexOf("[");
          const be = inner.lastIndexOf("]");
          const comments: string[] = [];
          if (bs >= 0 && be > bs) {
            try {
              const arr = JSON.parse(inner.slice(bs, be + 1));
              if (Array.isArray(arr)) {
                for (const it of arr) {
                  const c = String((it?.citation ?? it)?.comment ?? "").replace(/\s+/g, " ").trim();
                  if (c) comments.push(c);
                }
              }
            } catch {}
          }
          return [before, ...comments].filter(Boolean).join(" | ");
        };
        const bEntries = branchEntries(ctx);
        const humanPrompts: string[] = [];
        for (const e of bEntries) {
          if (e?.type === "message" && e.message?.role === "user") {
            const mc = e.message.content;
            const rawU = (typeof mc === "string" ? mc : Array.isArray(mc) ? mc.filter((b: any) => b?.type === "text" && typeof b.text === "string").map((b: any) => b.text).join("\n") : "").trim();
            if (rawU && !isSteerOrAutomatedWakeText(rawU) && !rawU.includes("<subagent_report ")) {
              const cleaned = cleanHumanPrompt(rawU);
              if (cleaned) humanPrompts.push(cleaned);
            }
          }
        }
        if (humanPrompts.length > 0) {
          originMissionLine = `\nWhole-Session Mission (Human #1): ${humanPrompts[0]!.slice(0, 240)}`;
          if (humanPrompts.length > 1) {
            latestHumanLine = `\nLatest Human Pivot (Human #${humanPrompts.length}): ${humanPrompts[humanPrompts.length - 1]!.slice(0, 280)}`;
          }
        }
        const t3Match = /in child thread\s+(thread:[^\s[\]]+)\s+\[completed\]/i.exec(prompt);
        if (t3Match?.[1]) {
          replyHandleLine = `\n1-on-1 WHY Handle: if this report asserts WHAT changed without proving which coordination disappeared or why strong rivals lost, challenge THIS mind 1-on-1 via t3_thread_send({ threadId: "${t3Match[1]}", message: "..." }) (use fresh delegate_task only for blind zero-context verification).`;
        }
        if (ctx?.cwd) {
          const shortStat = execFileSync("git", ["diff", "--shortstat", "HEAD"], { cwd: ctx.cwd, encoding: "utf8", timeout: 400, stdio: ["ignore", "pipe", "ignore"] }).trim();
          if (shortStat) {
            byteDeltaLine = `\nWorkspace Byte Delta: ${shortStat}`;
          }
        }
      } catch {}
      parts.push(`${SUBAGENT_VERIFY_REMINDER}${originMissionLine}${latestHumanLine}${byteDeltaLine}${replyHandleLine}`);
      pi.appendEntry(SUBAGENT_VERIFY_ENTRY_TYPE, { at: Date.now(), via: "subagent_wake" });
    }

    let parentMountBlock = "";
    if (!emittedParentMountNotice) {
      emittedParentMountNotice = true;
      try {
        const registeredTools = typeof (pi as any).getAllTools === "function"
          ? (pi as any).getAllTools()
          : (typeof (pi as any).getActiveTools === "function" ? (pi as any).getActiveTools() : undefined);
        parentMountBlock = buildParentFramesMountedNotice(ctx, { registeredTools });
        if (parentMountBlock) parts.push(parentMountBlock);
      } catch {}
    }

    let postCompressBlock = "";
    try {
      const entriesForCompress = branchEntries(ctx);
      const markerCount = countCompressedMarkers(entriesForCompress);
      if (markerCount > lastObservedCompressedMarkers) {
        const delta = markerCount - lastObservedCompressedMarkers;
        const unhydratedDelta = Math.max(0, delta - inTurnRehydratedCompressCount);
        inTurnRehydratedCompressCount = Math.max(0, inTurnRehydratedCompressCount - delta);
        lastObservedCompressedMarkers = markerCount;
        if (unhydratedDelta > 0) {
          pendingPostCompressRecall = true;
        }
      }
      if (pendingPostCompressRecall) {
        pendingPostCompressRecall = false;
        postCompressBlock = buildPostCompressPinBlock(ctx);
        if (postCompressBlock) parts.push(postCompressBlock);
      }
    } catch {
      pendingPostCompressRecall = false;
    }

    let refresh: Record<string, unknown> | undefined;
    if (isPeriodicRefreshEnabled()) {
      try {
        const entries = branchEntries(ctx);
        const session = collectSessionMetrics(entries);
        const usageTokens = ctx?.getContextUsage?.()?.tokens;
        const tokens = typeof usageTokens === "number" && Number.isFinite(usageTokens) && usageTokens >= 0
          ? usageTokens : session.rawTokens;
        const bucket = tokenBucket(tokens);
        if (bucket > latestRefreshBucket(entries, session.compactionId)) {
          const capsule = buildReminderCapsule();
          parts.push(capsule);
          refresh = {
            bucket,
            compactionId: session.compactionId,
            contextTokens: tokens,
            rawTokens: session.rawTokens,
            toolCalls: session.toolCalls,
            sourceHash: reminderSourceHash(capsule),
          };
        }
      } catch {
        // Refresh accounting failures must not suppress opt-in reminders.
      }
    }

    if (!parts.length) return undefined;
    const content = parts.join("\n\n");
    if (addLens) pi.appendEntry(LENS_ENTRY_TYPE, { at: Date.now() });
    if (strategicIgnition) {
      pi.appendEntry(STRATEGIC_IGNITION_ENTRY_TYPE, { at: Date.now(), kind: strategicIgnition.kind });
    }
    if (alignmentCheck) {
      pi.appendEntry(ALIGNMENT_CHECK_ENTRY_TYPE, { at: Date.now(), consecutiveChallenges: alignmentCheck.consecutiveChallenges });
    }
    if (parentMountBlock) {
      pi.appendEntry(PARENT_FRAMES_MOUNTED_ENTRY_TYPE, { at: Date.now(), bytes: Buffer.byteLength(parentMountBlock, "utf8") });
    }
    if (postCompressBlock) {
      pi.appendEntry(POST_COMPRESS_RECALL_ENTRY_TYPE, { at: Date.now(), bytes: Buffer.byteLength(postCompressBlock, "utf8") });
    }
    if (refresh) {
      pi.appendEntry(REFRESH_ENTRY_TYPE, refresh);
      ctx?.ui?.notify?.(
        `⟡ StateHarness checkpoint · ${formatCount(refresh.contextTokens as number)} tok · bucket ${refresh.bucket} (${TOKEN_INTERVAL / 1000}k cadence)`,
        "info",
      );
    }
    // This diagnostic now contains only the newly persisted reminder, never
    // a provider payload or a copy of the user's message.
    if (process.env.GUIDEPIN_DEBUG) {
      try { writeFileSync(process.env.GUIDEPIN_DEBUG, content); } catch {}
    }
    return {
      message: {
        customType: refresh
          ? REFRESH_ENTRY_TYPE
          : postCompressBlock
            ? POST_COMPRESS_RECALL_ENTRY_TYPE
            : parentMountBlock
              ? PARENT_FRAMES_MOUNTED_ENTRY_TYPE
              : alignmentCheck
                ? ALIGNMENT_CHECK_ENTRY_TYPE
              : strategicIgnition
                ? STRATEGIC_IGNITION_ENTRY_TYPE
              : LENS_ENTRY_TYPE,
        content,
        display: false,
      },
    };
  });
  pi.on("tool_result", (event, ctx) => {
    const reminders: string[] = [];
    const effectiveCwd = typeof ctx?.cwd === "string" && ctx.cwd.trim() ? ctx.cwd.trim() : process.cwd();
    const sessionId = ctx?.sessionManager?.getSessionId?.();
    hookArbiter.beginToolResult((event as any)?.toolCallId, sessionId);
    workingSetTracker.observeToolResult(event, effectiveCwd);
    const signalSnap = signalBus.observeToolResult(event);
    strategyRuntime.observeResolution(signalSnap);
    let attachedInTurnCompressCapsule = false;
    let attachedInTurnRehydration = false;
    let emittedAdvisorySlot = false;

    if (!event?.isError && !isToolError(event as never)) {
      const isDirectCompress = event?.toolName === "compress";
      const isTooltapCompress = event?.toolName === "tools" && (
        (event as any)?.input?.request === "compress"
        || (event as any)?.details?.executedTool === "compress"
      );
      if (isDirectCompress || isTooltapCompress) {
        const blocksCreated = (event as any)?.details?.blocksCreated;
        const compressText = extractEntryText(event);
        const failedCompressMarker = /❌\s*\[ACP\][^\n]*FAILED/i.test(compressText);
        if (!failedCompressMarker && (blocksCreated === undefined || (typeof blocksCreated === "number" && blocksCreated > 0))) {
          try {
            const rehydrateTargets = extractRehydrateTargetsFromCompressEvent(event);
            const rehydrated = buildInTurnPostCompressRehydration({
              cwd: effectiveCwd,
              sessionId: ctx?.sessionManager?.getSessionId?.(),
              activeAppendPath: resolveActiveAppendPath(effectiveCwd),
              rehydrateTargets,
              workingSet: workingSetTracker.topEntries(),
              completionGateState: completionGate.getStateSnapshot(),
            });
            if (rehydrated.text) {
              reminders.push(rehydrated.text);
              attachedInTurnCompressCapsule = true;
              if (rehydrated.text.includes("[Rehydrated Files & Frames")) {
                attachedInTurnRehydration = true;
              }
              pi.appendEntry(POST_COMPRESS_RECALL_ENTRY_TYPE, {
                at: Date.now(),
                inTurn: true,
                capsuleBytes: rehydrated.capsuleBytes,
                explicitBytes: rehydrated.explicitBytes,
                hydratedFiles: rehydrated.hydratedFiles.map((f) => `${f.path}#${f.tag}`),
              });
            }
            pendingPostCompressRecall = false;
            pendingPrefixResetPrune = true;
            const curMarkers = countCompressedMarkers(branchEntries(ctx));
            if (curMarkers > lastObservedCompressedMarkers) {
              lastObservedCompressedMarkers = curMarkers;
            } else {
              inTurnRehydratedCompressCount += 1;
            }
          } catch {
            pendingPostCompressRecall = true;
          }
        }
      }
    }
    if (!attachedInTurnCompressCapsule && signalBus.consumeSubagentReanchorThreshold(BOUNDARY_REANCHOR_SUBAGENT_THRESHOLD)) {
      try {
        const reanchored = buildBoundaryReanchorCapsule({
          cwd: effectiveCwd,
          sessionId,
          activeAppendPath: resolveActiveAppendPath(effectiveCwd),
          workingSet: workingSetTracker.topEntries(),
          completionGateState: completionGate.getStateSnapshot(),
          triggerReason: "subagent_receipts",
        });
        if (reanchored.text) {
          reminders.push(reanchored.text);
          pi.appendEntry(POST_COMPRESS_RECALL_ENTRY_TYPE, {
            at: Date.now(),
            inTurn: true,
            triggerReason: "subagent_receipts",
            capsuleBytes: reanchored.capsuleBytes,
            explicitBytes: reanchored.explicitBytes,
          });
        }
      } catch {}
    }
    const gateObs = completionGate.observeToolResult(event as never);
    if (gateObs.warning) {
      reminders.push(gateObs.warning);
    }
    const trigger = tracker.observeToolResult(event as never);
    if (trigger) {
      pi.appendEntry(INVERT_ENTRY_TYPE, {
        at: Date.now(),
        reason: trigger.reason,
        detail: trigger.detail,
        attemptCount: trigger.attemptCount,
        clusterFiles: trigger.clusterFiles,
        lastCleanHeadSha: trigger.lastCleanHeadSha,
      });
      const baseInvertMsg =
        trigger.reason === "persistent-failure-fingerprint"
          ? `${TWO_STRIKE_INVERT_REMINDER}\n${trigger.message}`
          : trigger.message;
      const blindPayoff = smartRecommenders.claimBlindGuessPayoffForInvert(signalSnap, hookArbiter, {
        sessionId,
        clusterFiles: trigger.clusterFiles,
        rawEvent: event as unknown as Record<string, unknown>,
        rawCtx: ctx as unknown as Record<string, unknown>,
      });
      reminders.push(blindPayoff ? `${baseInvertMsg}\n${blindPayoff}` : baseInvertMsg);
      emittedAdvisorySlot = true;
    }
    const spin = spinTracker.observeToolResult(event as never);
    if (spin) {
      pi.appendEntry(DUPLICATE_SPIN_ENTRY_TYPE, {
        at: Date.now(),
        reason: spin.reason,
        toolName: spin.toolName,
        count: spin.count,
        detail: spin.detail,
      });
      reminders.push(
        spin.reason === "repeated-unchanged-read"
          ? `[duplicate-spin-guard] ${spin.detail} — reuse the content/#HASH already in context or narrow with ::Symbol, :start..end, or grep instead of re-reading the full unchanged file.`
          : DUPLICATE_SPIN_REMINDER,
      );
      emittedAdvisorySlot = true;
    }
    if (!emittedAdvisorySlot) {
      try {
        const smartRes = smartRecommenders.evaluateToolResult(signalSnap, hookArbiter, {
          sessionId,
          rawEvent: event as unknown as Record<string, unknown>,
          rawCtx: ctx as unknown as Record<string, unknown>,
        });
        if (smartRes.fired) {
          pi.appendEntry(SMART_RECOMMENDER_ENTRY_TYPE, {
            at: Date.now(),
            recommenderId: smartRes.fired.id,
            targetHash: smartRes.fired.targetHash,
            signals: smartRes.fired.signals,
          });
          reminders.push(smartRes.fired.text);
          emittedAdvisorySlot = true;
        }
      } catch {
        // Smart recommender evaluation must never break tool_result flow.
      }
    }
    if (!emittedAdvisorySlot && !emittedSubagentVerifyForTurn && signalSnap.lastSubagentReceiptEvalOrResearch) {
      const isChildForTool = isVerifiedChildForGuidepin(ctx, typeof (pi as any).getAllTools === "function" ? (pi as any).getAllTools() : undefined);
      if (!isChildForTool) {
        emittedSubagentVerifyForTurn = true;
        pi.appendEntry(SUBAGENT_VERIFY_ENTRY_TYPE, { at: Date.now(), via: "tool_result" });
        reminders.push(SUBAGENT_VERIFY_REMINDER);
        emittedAdvisorySlot = true;
      }
    }
    if (!emittedAdvisorySlot) {
      try {
        const stratRes = strategyRuntime.evaluateToolResult(signalSnap, hookArbiter, {
          sessionId,
          rawEvent: event as unknown as Record<string, unknown>,
          rawCtx: ctx as unknown as Record<string, unknown>,
        });
        if (stratRes.fired.length > 0) {
          const win = stratRes.fired[0]!;
          pi.appendEntry(STRATEGY_CUSTOM_TYPE, {
            at: Date.now(),
            strategyId: win.strategyId,
            tier: win.tier,
            targetHash: win.targetHash,
          });
          reminders.push(win.text);
        }
      } catch {
        // Compiled strategy evaluation must never break tool_result flow.
      }
    }
    if (!reminders.length) return undefined;
    const rawBaseContent = Array.isArray(event.content) ? event.content : [];
    const baseContent = attachedInTurnRehydration
      ? rawBaseContent.map((block: any) => (
          block && block.type === "text" && typeof block.text === "string"
            ? {
                ...block,
                text: block.text.replace(/\s*[—–-]+\s*read these immediately if not auto-attached by your host\.?/gi, ""),
              }
            : block
        ))
      : rawBaseContent;
    return {
      content: [...baseContent, { type: "text", text: `\n\n${reminders.join("\n\n")}` }],
      ...((event as any).structuredContent !== undefined ? { structuredContent: (event as any).structuredContent } : {}),
    };
  });

  pi.on("message_update", (event: any) => {
    const delta = event?.assistantMessageEvent?.type === "thinking_delta"
      ? event?.assistantMessageEvent?.delta
      : (typeof event?.thinkingDelta === "string" ? event.thinkingDelta : "");
    if (delta) signalBus.observeThinkingDelta(delta);
  });

  pi.on("message_end", (event: any) => {
    const msg = event?.message;
    if (msg && msg.role === "assistant") {
      signalBus.observeAssistantMessage(msg);
    }
  });

  pi.on("tool_call", (event: any) => {
    signalBus.observeToolCall(event);
  });

  pi.on("context", (event: any, ctx: any) => {
    const curModelId = typeof ctx?.model?.id === "string" ? ctx.model.id : undefined;
    if (curModelId && lastObservedModelId && curModelId !== lastObservedModelId) {
      pendingPrefixResetPrune = true;
    }
    if (curModelId) lastObservedModelId = curModelId;
    // 0% mid-run KV-cache invalidation: prune resolved strategy notes ONLY at prefix-reset boundaries!
    if (!pendingPrefixResetPrune) return undefined;
    pendingPrefixResetPrune = false;
    if (!Array.isArray(event?.messages)) return undefined;
    const { messages, pruned } = pruneResolvedStrategyMessages(
      event.messages,
      (m) => strategyRuntime.isResolvedStrategyMessage(m),
    );
    return pruned > 0 ? { messages } : undefined;
  });

  pi.on("session_before_compact", (event: any) => {
    isCompacting = true;
    pendingCompletionNudge = null;
    pendingPrefixResetPrune = true;
    if (event?.preparation) {
      guardCompaction(event.preparation, {
        isResolvedStrategyMessage: (m) => strategyRuntime.isResolvedStrategyMessage(m),
      });
    }
  });
  pi.on("session_compact", () => {
    isCompacting = false;
    pendingPostCompressRecall = true;
    pendingPrefixResetPrune = true;
  });
  pi.on("session_compact_failed", () => {
    isCompacting = false;
  });

  pi.on("agent_before_settle", (event: any, ctx: any) => {
    beforeSettleHandledForRun = true;
    pendingCompletionNudge = null;
    const sessionId = ctx?.sessionManager?.getSessionId?.();
    if (nudgedForUserTurn || hookArbiter.hasSettledThisTurn(sessionId)) return undefined;
    if (isCompacting || Boolean(ctx?.isCompacting) || Boolean(event?.isCompacting)) return undefined;
    if (event?.outcome !== undefined && event.outcome !== "completed") return undefined;
    if (Boolean(ctx?.signal?.aborted) || Boolean(event?.aborted)) return undefined;

    const messages = Array.isArray(event?.messages) ? event.messages : [];
    let last = messages[messages.length - 1] as AssistantMessageLike | undefined;
    if (!last) {
      const entries = branchEntries(ctx);
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        if (entries[i]?.type === "message" && entries[i]?.message?.role === "assistant") {
          last = entries[i].message as AssistantMessageLike;
          break;
        }
      }
    }

    const snap = signalBus.snapshot();

    // Priority 1: Mechanical completion-claim gate
    const evaluation = completionGate.evaluateAssistantTurn({
      assistantMessage: last,
      isCompacting: false,
      aborted: false,
      sessionId,
      cwd: ctx?.cwd,
    });
    if (evaluation.shouldNudge && evaluation.nudgeMessage) {
      const dec = hookArbiter.claimSettleSlot(
        {
          id: "completion-claim-gate",
          tier: 2,
          phase: "agent_before_settle",
          confidence: 1.0,
          priority: 100,
          dedupeKey: "completion-claim-gate",
          targetHash: `${evaluation.lastMutationSeq}:${evaluation.lastVerifiedSeq}:${evaluation.reason}:${(evaluation.unresolvedLspErrorFiles ?? []).join(",")}`,
          text: evaluation.nudgeMessage,
          isMechanicalGate: true,
          customType: COMPLETION_CLAIM_GATE_ENTRY_TYPE,
        },
        snap.immunity,
        sessionId,
        event,
        ctx,
      );
      if (dec.accepted && dec.renderedText) {
        nudgedForUserTurn = true;
        completionGate.markNudged();
        pi.appendEntry(COMPLETION_CLAIM_GATE_ENTRY_TYPE, {
          at: Date.now(),
          via: "agent_before_settle",
          matchedClaim: evaluation.matchedClaim,
          lastMutationSeq: evaluation.lastMutationSeq,
          lastVerifiedSeq: evaluation.lastVerifiedSeq,
          unverifiedFiles: evaluation.unverifiedFiles,
          unresolvedFailedTestFiles: evaluation.unresolvedFailedTestFiles,
          retractedCount: evaluation.retractedBeliefs.length,
        });
        return {
          entries: [
            {
              type: "custom_message",
              customType: COMPLETION_CLAIM_GATE_ENTRY_TYPE,
              content: dec.renderedText,
              display: false,
            },
          ],
          continue: true,
        };
      }
    }

    // Priority 2: 4-Signal Smart Recommenders at settle boundary (e.g. high-risk domain + literal-only tests)
    try {
      const smartSettle = smartRecommenders.evaluateBeforeSettle(snap, hookArbiter, {
        sessionId,
        cwd: ctx?.cwd,
        assistantMessage: last,
        completionEval: evaluation,
        rawEvent: event,
        rawCtx: ctx,
      });
      if (smartSettle.fired) {
        nudgedForUserTurn = true;
        pi.appendEntry(SMART_RECOMMENDER_ENTRY_TYPE, {
          at: Date.now(),
          via: "agent_before_settle",
          recommenderId: smartSettle.fired.id,
          targetHash: smartSettle.fired.targetHash,
          signals: smartSettle.fired.signals,
        });
        return {
          entries: [
            {
              type: "custom_message",
              customType: SMART_RECOMMENDER_ENTRY_TYPE,
              recommenderId: smartSettle.fired.id,
              content: smartSettle.fired.text,
              display: false,
            },
          ],
          continue: true,
        };
      }
    } catch {}

    // Priority 3: Compiled conjunctive closeout strategies (e.g. suppressed-fork-closeout.yaml)
    try {
      const stratRes = strategyRuntime.evaluateBeforeSettle(snap, hookArbiter, {
        sessionId,
        rawEvent: event,
        rawCtx: ctx,
      });
      if (stratRes.fired.length > 0) {
        const win = stratRes.fired[0]!;
        nudgedForUserTurn = true;
        pi.appendEntry(STRATEGY_CUSTOM_TYPE, {
          at: Date.now(),
          via: "agent_before_settle",
          strategyId: win.strategyId,
          tier: win.tier,
          targetHash: win.targetHash,
        });
        return {
          entries: [
            {
              type: "custom_message",
              customType: STRATEGY_CUSTOM_TYPE,
              strategyId: win.strategyId,
              content: win.text,
              display: false,
            },
          ],
          continue: true,
        };
      }
    } catch {}

    return undefined;
  });

  pi.on("agent_end", (event: any, ctx: any) => {
    if (beforeSettleHandledForRun || nudgedForUserTurn) {
      pendingCompletionNudge = null;
      return;
    }
    const messages = Array.isArray(event?.messages) ? event.messages : [];
    const last = messages[messages.length - 1] as AssistantMessageLike | undefined;
    const evaluation = completionGate.evaluateAssistantTurn({
      assistantMessage: last,
      isCompacting: isCompacting || Boolean(ctx?.isCompacting) || Boolean(event?.isCompacting),
      aborted: Boolean(event?.aborted),
      sessionId: ctx?.sessionManager?.getSessionId?.(),
      cwd: ctx?.cwd,
    });
    if (evaluation.shouldNudge && evaluation.nudgeMessage) {
      pendingCompletionNudge = {
        evaluation,
        assistantTimestamp: typeof last?.timestamp === "number" ? last.timestamp : undefined,
      };
    } else {
      pendingCompletionNudge = null;
    }
  });

  pi.on("agent_settled", (event: any, ctx: any) => {
    if (beforeSettleHandledForRun) {
      beforeSettleHandledForRun = false;
      pendingCompletionNudge = null;
      return;
    }
    if (!pendingCompletionNudge || nudgedForUserTurn) {
      pendingCompletionNudge = null;
      return;
    }
    const pending = pendingCompletionNudge;
    pendingCompletionNudge = null;
    if (isCompacting || Boolean(ctx?.isCompacting) || Boolean(event?.isCompacting)) return;
    if (typeof ctx?.hasPendingMessages === "function" && ctx.hasPendingMessages()) return;

    if (pending.assistantTimestamp !== undefined) {
      const entries = branchEntries(ctx);
      let latestMsg: any;
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        if (entries[i]?.type === "message") {
          latestMsg = entries[i].message;
          break;
        }
      }
      if (latestMsg && (latestMsg.role !== "assistant" || latestMsg.timestamp !== pending.assistantTimestamp)) {
        return;
      }
    }

    const msg = pending.evaluation.nudgeMessage;
    if (!msg) return;
    nudgedForUserTurn = true;
    completionGate.markNudged();
    pi.appendEntry(COMPLETION_CLAIM_GATE_ENTRY_TYPE, {
      at: Date.now(),
      matchedClaim: pending.evaluation.matchedClaim,
      lastMutationSeq: pending.evaluation.lastMutationSeq,
      lastVerifiedSeq: pending.evaluation.lastVerifiedSeq,
      unverifiedFiles: pending.evaluation.unverifiedFiles,
      unresolvedFailedTestFiles: pending.evaluation.unresolvedFailedTestFiles,
      retractedCount: pending.evaluation.retractedBeliefs.length,
    });
    if (typeof (pi as any).sendMessage === "function") {
      (pi as any).sendMessage(
        {
          customType: COMPLETION_CLAIM_GATE_ENTRY_TYPE,
          content: msg,
          display: false,
        },
        { triggerTurn: true, deliverAs: "followUp" },
      );
    } else if (typeof (pi as any).sendUserMessage === "function") {
      (pi as any).sendUserMessage(msg, { deliverAs: "followUp" });
    }
  });

  // Register jeito's built-in Flexible Brainstorm Council roles (`council-inventor`, `council-skeptic`)
  // through pi-herdr-agents' standard role-pack discovery bus (100% inert when Herdr is absent).
  const bundledRolesDir = fileURLToPath(new URL("../../roles", import.meta.url));
  if (existsSync(bundledRolesDir) && typeof (pi as any).events?.on === "function") {
    const unsubscribeRoles = (pi as any).events.on(
      "pi-herdr-subagents:roles:discover:v1",
      (request: { apiVersion?: number; register?: (path: string) => void }) => {
        if (request?.apiVersion === 1 && typeof request.register === "function") {
          request.register(bundledRolesDir);
        }
      },
    );
    if (typeof unsubscribeRoles === "function") {
      pi.on("session_shutdown", () => {
        unsubscribeRoles();
      });
    }
  }
}
