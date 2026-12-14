// Native transcript inspection helpers (`sessions.*`) for Pi ~/.pi/agent/sessions/*.jsonl files.
import { execFileSync } from "node:child_process";
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { StringDecoder } from "node:string_decoder";
import { isSecretWorkspacePath, isSensitiveSystemPath, redactSecretsText } from "./secret-redactor.ts";
const MAX_SCAN_DEPTH = 3;
const HEADER_PEEK_BYTES = 8 * 1024;
const MAX_JSONL_BYTES = 512 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 256 * 1024;
const ERROR_TEXT_RE = /\b(?:EXIT\s+[1-9]\d*|Error:|TypeError:|SyntaxError:|ReferenceError:|Traceback|FAIL\b|FAILED\b|panic:|fatal:)/;
const ERROR_TEXT_TOOLS = new Set(["bash", "jobs", "codemode", "edit", "write", "lsp_validate"]);
function isErrorTextEligibleTool(toolName: string): boolean {
  return ERROR_TEXT_TOOLS.has(toolName.toLowerCase());
}

export interface SessionListItem {
  id: string;
  path: string;
  filename: string;
  cwd?: string;
  model?: string;
  timestamp?: string;
  mtimeMs: number;
  sizeBytes: number;
}

export interface SessionErrorEntry {
  line: number;
  turn: number;
  toolName: string;
  toolCallId?: string;
  exitCode?: number;
  isError: boolean;
  snippet: string;
}

export interface SessionDigest {
  ok: true;
  id: string;
  path: string;
  cwd?: string;
  model?: string;
  timestamp?: string;
  sizeBytes: number;
  totalLines: number;
  parseErrors: number;
  turns: number;
  userMessages: number;
  assistantMessages: number;
  toolCalls: number;
  toolResults: number;
  toolCounts: Record<string, number>;
  errorCount: number;
  nonZeroExitCount: number;
  errorsPreview: SessionErrorEntry[];
}

export interface SessionTurnEntry {
  turn: number;
  line: number;
  role: string;
  timestamp?: string;
  toolCalls?: Array<{ name: string; id?: string; argsPreview: string }>;
  toolName?: string;
  toolCallId?: string;
  isError?: boolean;
  exitCode?: number;
  textPreview: string;
  finalText?: string;
  thinkingChars?: number;
  thinkingPreview?: string;
  thinking?: string;
  toolErrors?: Array<{ toolName: string; exitCode?: number; snippet: string }>;
  hookInjections?: string[];
}

export function defaultSessionsRoot(overrideDir?: string): string {
  if (typeof overrideDir === "string" && overrideDir.trim()) return resolve(overrideDir.trim());
  const piAgentDir = process.env.PI_CODING_AGENT_DIR;
  if (typeof piAgentDir === "string" && piAgentDir.trim()) return join(resolve(piAgentDir.trim()), "sessions");
  const envDir = process.env.JEITO_SESSIONS_DIR;
  if (typeof envDir === "string" && envDir.trim()) return resolve(envDir.trim());
  return join(homedir(), ".pi", "agent", "sessions");
}

function isAllowedSessionFile(candidate: string, sessionsRoot: string): boolean {
  if (!candidate.toLowerCase().endsWith(".jsonl")) return false;
  if (!existsSync(candidate)) return false;
  let realCandidate: string;
  let realRoot: string;
  try {
    realCandidate = realpathSync(candidate);
    realRoot = existsSync(sessionsRoot) ? realpathSync(sessionsRoot) : resolve(sessionsRoot);
    if (!statSync(realCandidate).isFile()) return false;
  } catch {
    return false;
  }
  if (!realCandidate.toLowerCase().endsWith(".jsonl")) return false;
  return realCandidate.startsWith(realRoot + sep);
}

const SESSION_SECRET_BASENAME_RE = /^(?:\.env(?:\.|$)|vault\.db$|auth\.json$)/i;

function isSecretSessionPath(candidate: string): boolean {
  const clean = candidate.trim();
  if (!clean) return true;
  const base = basename(clean);
  if (SESSION_SECRET_BASENAME_RE.test(base)) return true;
  if (isSecretWorkspacePath(clean)) return true;
  if (isSensitiveSystemPath(clean)) return true;
  return false;
}

function validateExternalJsonlFile(candidate: string, origRaw: string): string {
  if (isSecretSessionPath(candidate)) {
    throw new Error(`Refused secret/credential path in sessions.* (outside allowed sessions directory): ${origRaw}`);
  }
  if (!candidate.toLowerCase().endsWith(".jsonl")) {
    throw new Error(`Session path outside allowed sessions directory or not a .jsonl file: ${origRaw}`);
  }
  if (!existsSync(candidate)) {
    throw new Error(`Session not found: ${origRaw}`);
  }
  let realCandidate: string;
  try {
    realCandidate = realpathSync(candidate);
    if (!statSync(realCandidate).isFile()) {
      throw new Error(`Session path is not a regular file: ${origRaw}`);
    }
  } catch (err) {
    if (err instanceof Error && /not a regular file/.test(err.message)) throw err;
    throw new Error(`Session not found: ${origRaw}`);
  }
  if (isSecretSessionPath(realCandidate)) {
    throw new Error(`Refused secret/credential path in sessions.* (outside allowed sessions directory): ${origRaw}`);
  }
  if (!realCandidate.toLowerCase().endsWith(".jsonl")) {
    throw new Error(`Session path outside allowed sessions directory or not a .jsonl file: ${origRaw}`);
  }
  return realCandidate;
}

function collectJsonlFiles(
  dir: string,
  sessionsRoot: string,
  depth = 0,
  out: Array<{ path: string; mtimeMs: number; sizeBytes: number }> = [],
): Array<{ path: string; mtimeMs: number; sizeBytes: number }> {
  if (depth > MAX_SCAN_DEPTH || !existsSync(dir)) return out;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectJsonlFiles(full, sessionsRoot, depth + 1, out);
    } else if (entry.name.toLowerCase().endsWith(".jsonl") && isAllowedSessionFile(full, sessionsRoot)) {
      try {
        const realFull = realpathSync(full);
        const st = statSync(realFull);
        out.push({ path: realFull, mtimeMs: st.mtimeMs, sizeBytes: st.size });
      } catch {}
    }
  }
  return out;
}
function peekSessionHeader(filePath: string): { id?: string; cwd?: string; timestamp?: string; model?: string } {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.alloc(HEADER_PEEK_BYTES);
    const bytesRead = readSync(fd, buf, 0, HEADER_PEEK_BYTES, 0);
    const chunk = buf.subarray(0, bytesRead).toString("utf8");
    const lines = chunk.split("\n").slice(0, 12);
    let id: string | undefined;
    let cwd: string | undefined;
    let timestamp: string | undefined;
    let model: string | undefined;
    for (const line of lines) {
      if (!line.trim()) continue;
      let parsed: any;
      try { parsed = JSON.parse(line); } catch { continue; }
      if (parsed?.type === "session") {
        if (typeof parsed.id === "string") id = parsed.id;
        if (typeof parsed.cwd === "string") cwd = parsed.cwd;
        if (typeof parsed.timestamp === "string") timestamp = parsed.timestamp;
      } else if (parsed?.type === "model_change" && !model) {
        const prov = typeof parsed.provider === "string" ? parsed.provider : "";
        const mod = typeof parsed.modelId === "string" ? parsed.modelId : "";
        if (mod) model = prov ? `${prov}/${mod}` : mod;
      }
    }
    return { id, cwd, timestamp, model };
  } catch {
    return {};
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

export function resolveSessionFile(pathOrId: string, opts?: { rootDir?: string; cwd?: string }): string {
  const raw = String(pathOrId ?? "").trim();
  if (!raw) throw new Error("sessions.* requires a session path or session id");
  const root = defaultSessionsRoot(opts?.rootDir);

  if (isAbsolute(raw)) {
    const direct = resolve(raw);
    return validateExternalJsonlFile(direct, raw);
  }

  const underRoot = resolve(root, raw);
  const realRoot = existsSync(root) ? realpathSync(root) : resolve(root);
  const escapesRoot = underRoot !== realRoot && !underRoot.startsWith(realRoot + sep) && underRoot !== resolve(root) && !underRoot.startsWith(resolve(root) + sep);
  if (escapesRoot || /(?:^|[\\/])\.\.(?:$|[\\/])/.test(raw)) {
    if (raw.toLowerCase().endsWith(".jsonl") && opts?.cwd && !isSecretSessionPath(raw)) {
      const fromCwd = resolve(opts.cwd, raw);
      if (existsSync(fromCwd)) {
        return validateExternalJsonlFile(fromCwd, raw);
      }
    }
    throw new Error(`Session path outside allowed sessions directory: ${raw}`);
  }
  if (existsSync(underRoot) && statSync(underRoot).isFile()) {
    if (!isAllowedSessionFile(underRoot, root)) {
      throw new Error(`Session path outside allowed sessions directory or not a .jsonl file: ${raw}`);
    }
    return realpathSync(underRoot);
  }
  if (raw.toLowerCase().endsWith(".jsonl") && opts?.cwd) {
    const fromCwd = resolve(opts.cwd, raw);
    if (existsSync(fromCwd)) {
      return validateExternalJsonlFile(fromCwd, raw);
    }
  }

  const all = collectJsonlFiles(root, root);
  all.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const needle = raw.toLowerCase();
  const match = all.find((f) => {
    const base = basename(f.path).toLowerCase();
    return base === needle || base.includes(needle) || f.path.toLowerCase().endsWith(needle);
  });
  if (match) return match.path;
  // Also check session id field in headers of recent 100 files
  for (const f of all.slice(0, 100)) {
    const hdr = peekSessionHeader(f.path);
    if (hdr.id && (hdr.id === raw || hdr.id.startsWith(raw))) return f.path;
  }
  throw new Error(`Session not found: ${raw}`);
}

export function listSessions(opts: {
  limit?: number;
  cwd?: string;
  since?: string | number;
  query?: string;
  rootDir?: string;
} = {}): { ok: true; rootDir: string; totalFound: number; sessions: SessionListItem[] } {
  const root = defaultSessionsRoot(opts.rootDir);
  const limit = Math.max(1, Math.min(200, Math.floor(Number(opts.limit) || 20)));
  const cwdFilter = typeof opts.cwd === "string" && opts.cwd.trim() ? opts.cwd.trim().toLowerCase() : "";
  const queryFilter = typeof opts.query === "string" && opts.query.trim() ? opts.query.trim().toLowerCase() : "";
  let sinceMs = 0;
  if (typeof opts.since === "number" && Number.isFinite(opts.since)) sinceMs = opts.since;
  else if (typeof opts.since === "string" && opts.since.trim()) {
    const parsed = Date.parse(opts.since);
    if (!Number.isNaN(parsed)) sinceMs = parsed;
  }

  const all = collectJsonlFiles(root, root);
  all.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const sessions: SessionListItem[] = [];
  for (const file of all) {
    if (sinceMs > 0 && file.mtimeMs < sinceMs) continue;
    const filename = basename(file.path);
    if (!cwdFilter && queryFilter && !filename.toLowerCase().includes(queryFilter) && !file.path.toLowerCase().includes(queryFilter)) {
      // Peek header only if filename didn't match query
      const hdr = peekSessionHeader(file.path);
      const hay = `${hdr.id ?? ""} ${hdr.cwd ?? ""} ${hdr.model ?? ""}`.toLowerCase();
      if (!hay.includes(queryFilter)) continue;
      sessions.push({
        id: hdr.id || filename.replace(/\.jsonl$/, ""),
        path: file.path,
        filename,
        ...(hdr.cwd ? { cwd: hdr.cwd } : {}),
        ...(hdr.model ? { model: hdr.model } : {}),
        ...(hdr.timestamp ? { timestamp: hdr.timestamp } : {}),
        mtimeMs: file.mtimeMs,
        sizeBytes: file.sizeBytes,
      });
    } else {
      const hdr = peekSessionHeader(file.path);
      if (cwdFilter && !(hdr.cwd ?? "").toLowerCase().includes(cwdFilter) && !file.path.toLowerCase().includes(cwdFilter)) {
        continue;
      }
      if (queryFilter) {
        const hay = `${filename} ${hdr.id ?? ""} ${hdr.cwd ?? ""} ${hdr.model ?? ""}`.toLowerCase();
        if (!hay.includes(queryFilter)) continue;
      }
      sessions.push({
        id: hdr.id || filename.replace(/\.jsonl$/, ""),
        path: file.path,
        filename,
        ...(hdr.cwd ? { cwd: hdr.cwd } : {}),
        ...(hdr.model ? { model: hdr.model } : {}),
        ...(hdr.timestamp ? { timestamp: hdr.timestamp } : {}),
        mtimeMs: file.mtimeMs,
        sizeBytes: file.sizeBytes,
      });
    }
    if (sessions.length >= limit) break;
  }

  return { ok: true, rootDir: root, totalFound: all.length, sessions };
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object" && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}

function extractMessageThinking(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "thinking" || block.type === "reasoning") {
      const t = typeof block.thinking === "string"
        ? block.thinking
        : typeof block.text === "string"
          ? block.text
          : "";
      if (t) parts.push(t);
    }
  }
  return parts.join("\n");
}

function extractExitCode(msg: any, text: string, toolName = ""): number | undefined {
  const direct = msg?.details?.exitCode ?? msg?.structuredContent?.exitCode;
  if (typeof direct === "number" && Number.isInteger(direct)) return direct;
  if (!toolName || isErrorTextEligibleTool(toolName)) {
    const m = /\bEXIT\s+(\d+)\b/.exec(text);
    if (m) return Number(m[1]);
  }
  return undefined;
}

function cleanSnippet(text: string, maxLen = 280): string {
  const redacted = redactSecretsText(String(text ?? "").replace(/\s+/g, " ").trim(), { credentialFile: true });
  return redacted.length > maxLen ? `${redacted.slice(0, maxLen - 1)}…` : redacted;
}

const HOOK_INJECTION_PATTERNS: RegExp[] = [
  /<system-reminder>[\s\S]*?<\/system-reminder>/gi,
  /\[(?:guidepin|Hook|Host receipt|Stashed rejected payload|stale-frame|⚠\s*[^\]]+)[^\]]*\]/gi,
  /^⚠\s*Note:[^\r\n]+/gim,
];

function extractHookInjectionsFromText(text: string): string[] {
  if (!text) return [];
  const hits: string[] = [];
  const seen = new Set<string>();
  for (const re of HOOK_INJECTION_PATTERNS) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const snip = cleanSnippet(m[0], 200);
      if (snip && !seen.has(snip)) {
        seen.add(snip);
        hits.push(snip);
        if (hits.length >= 8) return hits;
      }
    }
  }
  return hits;
}

function iterateSessionLines(filePath: string): { sizeBytes: number; iter: Iterable<[number, string]> } {
  const st = statSync(filePath);
  if (st.size > MAX_JSONL_BYTES) {
    throw new Error(`Session file exceeds ${MAX_JSONL_BYTES} byte safety cap (${st.size} bytes)`);
  }
  function* gen(): Generator<[number, string], void, undefined> {
    const fd = openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    const decoder = new StringDecoder("utf8");
    let carry = "";
    let lineIdx = 0;
    try {
      while (true) {
        const bytesRead = readSync(fd, buf, 0, STREAM_CHUNK_BYTES, null);
        if (bytesRead <= 0) break;
        carry += decoder.write(buf.subarray(0, bytesRead));
        let nl = carry.indexOf("\n");
        while (nl !== -1) {
          let line = carry.slice(0, nl);
          if (line.endsWith("\r")) line = line.slice(0, -1);
          yield [lineIdx++, line];
          carry = carry.slice(nl + 1);
          nl = carry.indexOf("\n");
        }
      }
      carry += decoder.end();
      if (carry.length > 0) {
        if (carry.endsWith("\r")) carry = carry.slice(0, -1);
        yield [lineIdx++, carry];
      }
    } finally {
      try { closeSync(fd); } catch {}
    }
  }
  return { sizeBytes: st.size, iter: gen() };
}

export function digestSession(pathOrId: string, opts?: { rootDir?: string; cwd?: string }): SessionDigest {
  const filePath = resolveSessionFile(pathOrId, opts);
  const { iter, sizeBytes } = iterateSessionLines(filePath);

  let id = basename(filePath).replace(/\.jsonl$/, "");
  let cwd: string | undefined;
  let model: string | undefined;
  let timestamp: string | undefined;
  let parseErrors = 0;
  let turns = 0;
  let userMessages = 0;
  let assistantMessages = 0;
  let toolCalls = 0;
  let toolResults = 0;
  let errorCount = 0;
  let nonZeroExitCount = 0;
  const toolCountsMap = new Map<string, number>();
  const toolCallNamesById = new Map<string, string>();
  const errorsPreview: SessionErrorEntry[] = [];
  let totalLines = 0;

  for (const [i, rawLine] of iter) {
    totalLines++;
    if (!rawLine.trim()) continue;
    let entry: any;
    try {
      entry = JSON.parse(rawLine);
    } catch {
      parseErrors++;
      continue;
    }
    if (entry?.type === "session") {
      if (typeof entry.id === "string" && entry.id) id = entry.id;
      if (typeof entry.cwd === "string") cwd = entry.cwd;
      if (typeof entry.timestamp === "string") timestamp = entry.timestamp;
      continue;
    }
    if (entry?.type === "model_change") {
      const prov = typeof entry.provider === "string" ? entry.provider : "";
      const mod = typeof entry.modelId === "string" ? entry.modelId : "";
      if (mod) model = prov ? `${prov}/${mod}` : mod;
      continue;
    }
    if (entry?.type !== "message" || !entry.message) continue;
    const msg = entry.message;
    const role = String(msg.role ?? "");
    if (role !== "system") turns++;

    if (role === "user") {
      userMessages++;
    } else if (role === "assistant") {
      assistantMessages++;
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block && block.type === "toolCall" && typeof block.name === "string") {
            toolCalls++;
            toolCountsMap.set(block.name, (toolCountsMap.get(block.name) ?? 0) + 1);
            if (typeof block.id === "string") toolCallNamesById.set(block.id, block.name);
          }
        }
      }
    } else if (role === "toolResult") {
      toolResults++;
      const toolName = String(msg.toolName || (msg.toolCallId ? toolCallNamesById.get(msg.toolCallId) : "") || "unknown");
      const text = extractMessageText(msg.content);
      const exitCode = extractExitCode(msg, text, toolName);
      const isErr = Boolean(msg.isError) || (typeof exitCode === "number" && exitCode !== 0);
      if (typeof exitCode === "number" && exitCode !== 0) nonZeroExitCount++;
      if (isErr || (!msg.isError && exitCode === undefined && isErrorTextEligibleTool(toolName) && ERROR_TEXT_RE.test(text))) {
        errorCount++;
        if (errorsPreview.length < 10) {
          errorsPreview.push({
            line: i + 1,
            turn: turns,
            toolName,
            ...(typeof msg.toolCallId === "string" ? { toolCallId: msg.toolCallId } : {}),
            ...(typeof exitCode === "number" ? { exitCode } : {}),
            isError: Boolean(msg.isError),
            snippet: cleanSnippet(text),
          });
        }
      }
    }
  }

  const sortedToolCounts = Object.fromEntries(
    [...toolCountsMap.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
  );

  return {
    ok: true,
    id,
    path: filePath,
    ...(cwd ? { cwd } : {}),
    ...(model ? { model } : {}),
    ...(timestamp ? { timestamp } : {}),
    sizeBytes,
    totalLines,
    parseErrors,
    turns,
    userMessages,
    assistantMessages,
    toolCalls,
    toolResults,
    toolCounts: sortedToolCounts,
    errorCount,
    nonZeroExitCount,
    errorsPreview,
  };
}

export function extractSessionErrors(
  pathOrId: string,
  opts: { limit?: number; tool?: string; rootDir?: string; cwd?: string } = {},
): { ok: true; id: string; path: string; totalErrors: number; errors: SessionErrorEntry[] } {
  const filePath = resolveSessionFile(pathOrId, opts);
  const { iter } = iterateSessionLines(filePath);
  const limit = Math.max(1, Math.min(200, Math.floor(Number(opts.limit) || 50)));
  const toolFilter = typeof opts.tool === "string" && opts.tool.trim() ? opts.tool.trim().toLowerCase() : "";

  let id = basename(filePath).replace(/\.jsonl$/, "");
  let turns = 0;
  let totalErrors = 0;
  const toolCallNamesById = new Map<string, string>();
  const errors: SessionErrorEntry[] = [];

  for (const [i, rawLine] of iter) {
    if (!rawLine.trim()) continue;
    let entry: any;
    try { entry = JSON.parse(rawLine); } catch { continue; }
    if (entry?.type === "session" && typeof entry.id === "string") { id = entry.id; continue; }
    if (entry?.type !== "message" || !entry.message) continue;
    const msg = entry.message;
    const role = String(msg.role ?? "");
    if (role !== "system") turns++;
    if (role === "assistant" && Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block?.type === "toolCall" && typeof block.id === "string" && typeof block.name === "string") {
          toolCallNamesById.set(block.id, block.name);
        }
      }
      continue;
    }
    if (role !== "toolResult") continue;
    const toolName = String(msg.toolName || (msg.toolCallId ? toolCallNamesById.get(msg.toolCallId) : "") || "unknown");
    const text = extractMessageText(msg.content);
    const exitCode = extractExitCode(msg, text, toolName);
    const isErr = Boolean(msg.isError)
      || (typeof exitCode === "number" && exitCode !== 0)
      || (!msg.isError && exitCode === undefined && isErrorTextEligibleTool(toolName) && ERROR_TEXT_RE.test(text));
    if (!isErr) continue;
    if (toolFilter && toolName.toLowerCase() !== toolFilter) continue;
    totalErrors++;
    if (errors.length < limit) {
      errors.push({
        line: i + 1,
        turn: turns,
        toolName,
        ...(typeof msg.toolCallId === "string" ? { toolCallId: msg.toolCallId } : {}),
        ...(typeof exitCode === "number" ? { exitCode } : {}),
        isError: Boolean(msg.isError),
        snippet: cleanSnippet(text, 360),
      });
    }
  }

  return { ok: true, id, path: filePath, totalErrors, errors };
}

export function readSessionTurns(
  pathOrId: string,
  opts: {
    from?: number;
    to?: number;
    limit?: number;
    role?: string;
    includeSystem?: boolean;
    includeThinking?: boolean;
    maxChars?: number;
    rootDir?: string;
    cwd?: string;
  } = {},
): { ok: true; id: string; path: string; totalTurns: number; turns: SessionTurnEntry[] } {
  const filePath = resolveSessionFile(pathOrId, opts);
  const { iter } = iterateSessionLines(filePath);
  const from = Math.max(1, Math.floor(Number(opts.from) || 1));
  const limit = Math.max(1, Math.min(200, Math.floor(Number(opts.limit) || 40)));
  const to = opts.to !== undefined ? Math.max(from, Math.floor(Number(opts.to))) : Number.MAX_SAFE_INTEGER;
  const roleFilter = typeof opts.role === "string" && opts.role.trim() ? opts.role.trim().toLowerCase() : "";
  const includeThinking = opts.includeThinking === true;
  const rawMaxChars = Number(opts.maxChars);
  const maxThinkingChars = Number.isFinite(rawMaxChars) && rawMaxChars >= 1
    ? Math.min(8000, Math.floor(rawMaxChars))
    : 600;

  let id = basename(filePath).replace(/\.jsonl$/, "");
  let turnIdx = 0;
  const toolCallNamesById = new Map<string, string>();
  const assistantTurnByCallId = new Map<string, SessionTurnEntry>();
  const out: SessionTurnEntry[] = [];

  for (const [i, rawLine] of iter) {
    if (!rawLine.trim()) continue;
    let entry: any;
    try { entry = JSON.parse(rawLine); } catch { continue; }
    if (entry?.type === "session" && typeof entry.id === "string") { id = entry.id; continue; }
    if (entry?.type === "custom" && typeof entry.content === "string") {
      const lastOut = out[out.length - 1];
      if (lastOut) {
        const inj = cleanSnippet(entry.content, 200);
        if (inj) (lastOut.hookInjections ??= []).push(inj);
      }
      continue;
    }
    if (entry?.type !== "message" || !entry.message) continue;
    const msg = entry.message;
    const role = String(msg.role ?? "");
    if (role === "system" && !opts.includeSystem) continue;
    turnIdx++;

    const text = extractMessageText(msg.content);
    const hookHits = extractHookInjectionsFromText(text);
    if (role === "assistant" && Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block?.type === "toolCall" && typeof block.id === "string" && typeof block.name === "string") {
          toolCallNamesById.set(block.id, block.name);
        }
      }
    }

    if (role === "toolResult" && typeof msg.toolCallId === "string") {
      const owner = assistantTurnByCallId.get(msg.toolCallId);
      if (owner) {
        const tName = String(msg.toolName || toolCallNamesById.get(msg.toolCallId) || "unknown");
        const tExit = extractExitCode(msg, text, tName);
        const tErr = Boolean(msg.isError)
          || (typeof tExit === "number" && tExit !== 0)
          || (!msg.isError && tExit === undefined && isErrorTextEligibleTool(tName) && ERROR_TEXT_RE.test(text));
        if (tErr) {
          (owner.toolErrors ??= []).push({
            toolName: redactSecretsText(tName),
            ...(typeof tExit === "number" ? { exitCode: tExit } : {}),
            snippet: cleanSnippet(text, 280),
          });
        }
        if (hookHits.length > 0) {
          const dest = (owner.hookInjections ??= []);
          for (const h of hookHits) {
            if (!dest.includes(h) && dest.length < 8) dest.push(h);
          }
        }
      }
    }

    if (turnIdx < from || turnIdx > to) continue;
    if (roleFilter && role.toLowerCase() !== roleFilter) continue;
    if (out.length >= limit) continue;

    const record: SessionTurnEntry = {
      turn: turnIdx,
      line: i + 1,
      role,
      ...(typeof entry.timestamp === "string" ? { timestamp: entry.timestamp } : {}),
      textPreview: cleanSnippet(text, 320),
      finalText: cleanSnippet(text, maxThinkingChars),
      ...(hookHits.length > 0 ? { hookInjections: hookHits } : {}),
    };
    if (role === "assistant") {
      const thinkingText = extractMessageThinking(msg.content);
      record.thinkingChars = thinkingText.length;
      if (includeThinking) {
        const cleanThinking = cleanSnippet(thinkingText, maxThinkingChars);
        record.thinkingPreview = cleanThinking;
        record.thinking = cleanThinking;
      }
      if (Array.isArray(msg.content)) {
        const calls = msg.content
          .filter((b: any) => b?.type === "toolCall" && typeof b.name === "string")
          .map((b: any) => {
            if (typeof b.id === "string") assistantTurnByCallId.set(b.id, record);
            return {
              name: String(b.name),
              ...(typeof b.id === "string" ? { id: b.id } : {}),
              argsPreview: cleanSnippet(typeof b.arguments === "string" ? b.arguments : JSON.stringify(b.arguments ?? {}), 160),
            };
          });
        if (calls.length > 0) record.toolCalls = calls;
      }
    }
    if (role === "toolResult") {
      record.toolName = String(msg.toolName || (msg.toolCallId ? toolCallNamesById.get(msg.toolCallId) : "") || "unknown");
      if (typeof msg.toolCallId === "string") record.toolCallId = msg.toolCallId;
      record.isError = Boolean(msg.isError);
      const exitCode = extractExitCode(msg, text, record.toolName);
      if (typeof exitCode === "number") record.exitCode = exitCode;
      const isErr = Boolean(msg.isError)
        || (typeof exitCode === "number" && exitCode !== 0)
        || (!msg.isError && exitCode === undefined && isErrorTextEligibleTool(record.toolName) && ERROR_TEXT_RE.test(text));
      if (isErr) {
        record.toolErrors = [{
          toolName: redactSecretsText(record.toolName),
          ...(typeof exitCode === "number" ? { exitCode } : {}),
          snippet: cleanSnippet(text, 280),
        }];
      }
    }
    out.push(record);
  }

  return { ok: true, id, path: filePath, totalTurns: turnIdx, turns: out };
}

// ============================================================================
// Wave G2: `<15ms` 3-Tier Subagent Flight-Recorder (`sessions.live()`)
// ============================================================================

export type LiveSessionState =
  | "TOOL_RUNNING"
  | "STREAMING"
  | "THINKING_SUSPECT"
  | "PROVIDER_STALLED"
  | "IDLE"
  | "DONE"
  | "FAILED";

export type LiveSessionSource = "herdr_runtime" | "cwd_dir" | "worktree_dir" | "global_scan";

export interface LiveSessionLastTool {
  name: string;
  status: "running" | "ok" | "error";
  elapsedMs?: number;
}

export interface LiveSessionStatus {
  id: string;
  name?: string;
  path: string;
  cwd?: string;
  model?: string;
  state: LiveSessionState;
  turns: number;
  turnsEstimated: boolean;
  lastTool?: LiveSessionLastTool;
  pendingTools: string[];
  recentErrors: number;
  mutatedFiles: string[];
  lastActivityAgeMs: number;
  stuckThinking: boolean;
  source: LiveSessionSource;
  sizeBytes: number;
}

export interface LiveSessionsOptions {
  cwd?: string;
  windowMinutes?: number;
  limit?: number;
  allWorkspaces?: boolean;
  stuckThresholdMs?: number;
  rootDir?: string;
  sessionsDir?: string;
  nowMs?: number;
}

export interface LiveSessionsResult {
  ok: true;
  rootDir: string;
  cwd: string;
  windowMinutes: number;
  durationMs: number;
  totalActive: number;
  sessions: LiveSessionStatus[];
  text: string;
}

const HERDR_RUNTIME_SYMBOL = Symbol.for("pi-subagents/runtime");
const LIVE_HEAD_BYTES = 4 * 1024;
const LIVE_TAIL_BYTES = 64 * 1024;
const LIVE_DEFAULT_WINDOW_MINUTES = 45;
const LIVE_DEFAULT_STUCK_THRESHOLD_MS = 90_000;
const LIVE_STREAMING_FRESH_MS = 15_000;
const LIVE_DONE_IDLE_MS = 5 * 60_000;
const WORKTREE_CACHE_TTL_MS = 10_000;
const GLOBAL_DIR_CACHE_TTL_MS = 5_000;
const MAX_DIR_STAT_ALL = 80;
const RECENT_ISO_KEEP = 80;
const ISO_FILENAME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}/;

interface SubagentActivityRecord {
  runningChildId?: string;
  updatedAt?: number;
  phase?: string;
  activeScope?: string;
  activeSince?: number;
  toolActive?: boolean;
  providerActive?: boolean;
  toolName?: string;
  toolStartedAt?: number;
  toolEndedAt?: number;
}

interface HerdrChildHint {
  id: string;
  name?: string;
  sessionFile?: string;
  activityFile?: string;
  activity?: SubagentActivityRecord;
  startTime?: number;
  worktreePath?: string;
  model?: string;
}

interface WorktreeCacheEntry {
  expiresAt: number;
  worktreesDir?: string;
  worktreesDirMtimeMs?: number;
  paths: string[];
  encodedDirs: string[];
}

interface DirScanCacheEntry {
  dirMtimeMs: number;
  expiresAt: number;
  coldSkipUntil?: number;
  missing?: boolean;
  hotFiles: string[];
}

const worktreeCache = new Map<string, WorktreeCacheEntry>();
const globalDirCache = new Map<string, { expiresAt: number; dirs: string[] }>();
const dirScanCache = new Map<string, DirScanCacheEntry>();
const headTailCache = new Map<string, { mtimeMs: number; sizeBytes: number; info: ReturnType<typeof inspectSessionHeadTail> }>();
const HEAD_TAIL_CACHE_MAX = 128;
const DIR_SCAN_CACHE_TTL_MS = 10_000;
const COLD_WORKTREE_SKIP_MS = 3_000;
const DIR_SCAN_CACHE_MAX = 256;
const RECENT_ISO_MIN_KEEP = 12;

function parseIsoFilenameMs(name: string): number {
  // Format: YYYY-MM-DDTHH-MM-SS-mmmZ_...
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})/.exec(name);
  if (!m) return NaN;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
}
export function encodeSessionDirName(dirPath: string): string {
  const normalized = resolve(dirPath).replace(/^[\\/]+/, "").replace(/[\\/]/g, "-");
  return `--${normalized}--`;
}

function candidateEncodedDirNames(dirPath: string): string[] {
  const abs = resolve(dirPath);
  const names = new Set<string>([encodeSessionDirName(abs)]);
  try {
    const real = realpathSync(abs);
    if (real !== abs) names.add(encodeSessionDirName(real));
  } catch {}
  return [...names];
}

function isContainedUnderRoot(candidate: string, realRoot: string): string | null {
  try {
    const real = realpathSync(candidate);
    if (real === realRoot || real.startsWith(realRoot + sep)) return real;
    return null;
  } catch {
    return null;
  }
}

function findGitCommonDirFast(startDir: string): { commonDir: string; mainWorktree: string } | null {
  let cur = resolve(startDir);
  for (let depth = 0; depth < 24; depth++) {
    const dotGit = join(cur, ".git");
    try {
      const st = statSync(dotGit);
      if (st.isDirectory()) {
        return { commonDir: dotGit, mainWorktree: cur };
      }
      if (st.isFile()) {
        const raw = readFileSync(dotGit, "utf8").trim();
        const m = /^gitdir:\s*(.+)$/im.exec(raw);
        if (m && m[1]) {
          const gitdir = isAbsolute(m[1].trim()) ? resolve(m[1].trim()) : resolve(cur, m[1].trim());
          const commonFile = join(gitdir, "commondir");
          if (existsSync(commonFile)) {
            const relCommon = readFileSync(commonFile, "utf8").trim();
            const commonDir = isAbsolute(relCommon) ? resolve(relCommon) : resolve(gitdir, relCommon);
            return { commonDir, mainWorktree: dirname(commonDir) };
          }
          if (basename(dirname(gitdir)) === "worktrees") {
            const commonDir = dirname(dirname(gitdir));
            return { commonDir, mainWorktree: dirname(commonDir) };
          }
          return { commonDir: gitdir, mainWorktree: cur };
        }
      }
    } catch {}
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function discoverGitWorktreeEncodedDirs(cwd: string, now: number): string[] {
  const key = resolve(cwd);
  const cached = worktreeCache.get(key);
  if (cached && now < cached.expiresAt) {
    if (!cached.worktreesDir) return cached.encodedDirs;
    try {
      const st = statSync(cached.worktreesDir);
      if (st.mtimeMs === cached.worktreesDirMtimeMs) return cached.encodedDirs;
    } catch {
      return cached.encodedDirs;
    }
  }
  const found = new Set<string>();
  let worktreesDir: string | undefined;
  let worktreesDirMtimeMs: number | undefined;

  const gitInfo = findGitCommonDirFast(key);
  if (gitInfo) {
    found.add(gitInfo.mainWorktree);
    const wtDir = join(gitInfo.commonDir, "worktrees");
    try {
      const wtStat = statSync(wtDir);
      if (wtStat.isDirectory()) {
        worktreesDir = wtDir;
        worktreesDirMtimeMs = wtStat.mtimeMs;
        const entries = readdirSync(wtDir, { withFileTypes: true });
        for (const ent of entries) {
          if (!ent.isDirectory()) continue;
          const gdFile = join(wtDir, ent.name, "gitdir");
          try {
            const gdRaw = readFileSync(gdFile, "utf8").trim();
            if (!gdRaw) continue;
            const gdPath = isAbsolute(gdRaw) ? resolve(gdRaw) : resolve(wtDir, ent.name, gdRaw);
            found.add(dirname(gdPath));
          } catch {}
        }
      }
    } catch {}

    // Also include sibling Herdr worktrees under ~/.herdr/worktrees/<repoName>/* if present
    const repoName = basename(gitInfo.mainWorktree);
    if (repoName) {
      const herdrRepoDir = join(homedir(), ".herdr", "worktrees", repoName);
      try {
        if (existsSync(herdrRepoDir)) {
          for (const ent of readdirSync(herdrRepoDir, { withFileTypes: true })) {
            if (ent.isDirectory()) found.add(join(herdrRepoDir, ent.name));
          }
        }
      } catch {}
    }
  } else if (existsSync(key)) {
    // Fallback to `git worktree list --porcelain` when pure-FS .git discovery didn't match
    try {
      const out = execFileSync("git", ["worktree", "list", "--porcelain"], {
        cwd: key,
        encoding: "utf8",
        timeout: 1500,
        stdio: ["ignore", "pipe", "ignore"],
      });
      for (const line of out.split(/\r?\n/)) {
        if (line.startsWith("worktree ")) {
          const p = line.slice(9).trim();
          if (p) found.add(resolve(p));
        }
      }
    } catch {}
  }

  const paths = [...found];
  const encodedSet = new Set<string>();
  for (const wtPath of paths) {
    for (const enc of candidateEncodedDirNames(wtPath)) encodedSet.add(enc);
  }
  const encodedDirs = [...encodedSet];
  worktreeCache.set(key, {
    expiresAt: now + WORKTREE_CACHE_TTL_MS,
    worktreesDir,
    worktreesDirMtimeMs,
    paths,
    encodedDirs,
  });
  return encodedDirs;
}

function readActivityJsonBounded(filePath: string, realRoot: string): SubagentActivityRecord | undefined {
  const real = isContainedUnderRoot(filePath, realRoot);
  if (!real || !real.toLowerCase().endsWith(".json")) return undefined;
  let fd: number | undefined;
  try {
    const st = statSync(real);
    if (!st.isFile() || st.size === 0 || st.size > 32 * 1024) return undefined;
    fd = openSync(real, "r");
    const buf = Buffer.alloc(st.size);
    const n = readSync(fd, buf, 0, st.size, 0);
    const parsed = JSON.parse(buf.subarray(0, n).toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    return parsed as SubagentActivityRecord;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

function collectTier0Telemetry(
  realRoot: string,
  cwdEncodedDirs: string[],
  windowMs: number,
  now: number,
): {
  herdrBySessionPath: Map<string, HerdrChildHint>;
  activityByChildId: Map<string, SubagentActivityRecord>;
} {
  const herdrBySessionPath = new Map<string, HerdrChildHint>();
  const activityByChildId = new Map<string, SubagentActivityRecord>();

  // Tier 0a: in-process pi-herdr-agents runtime registry (zero I/O)
  try {
    const rt = (globalThis as Record<symbol, any>)[HERDR_RUNTIME_SYMBOL];
    const rawMap = rt?.runningSubagents;
    const entries: any[] = [];
    if (rawMap instanceof Map) {
      for (const v of rawMap.values()) entries.push(v);
    } else if (Array.isArray(rawMap)) {
      entries.push(...rawMap);
    } else if (rawMap && typeof rawMap === "object") {
      entries.push(...Object.values(rawMap));
    }

    for (const child of entries) {
      if (!child || typeof child !== "object") continue;
      const id = typeof child.id === "string" && child.id ? child.id : "";
      const name = typeof child.name === "string" && child.name ? child.name : undefined;
      let activity: SubagentActivityRecord | undefined =
        child.activity && typeof child.activity === "object" ? child.activity : undefined;
      if (typeof child.activityFile === "string" && child.activityFile) {
        const diskAct = readActivityJsonBounded(child.activityFile, realRoot);
        if (diskAct && (!activity || (diskAct.updatedAt ?? 0) >= (activity.updatedAt ?? 0))) {
          activity = diskAct;
        }
      }
      if (activity && id) activityByChildId.set(id, activity);
      if (activity?.runningChildId) activityByChildId.set(activity.runningChildId, activity);

      if (typeof child.sessionFile === "string" && child.sessionFile) {
        const realSf = isContainedUnderRoot(child.sessionFile, realRoot);
        if (realSf && realSf.toLowerCase().endsWith(".jsonl")) {
          herdrBySessionPath.set(realSf, {
            id: id || basename(realSf, ".jsonl"),
            name,
            sessionFile: realSf,
            activityFile: typeof child.activityFile === "string" ? child.activityFile : undefined,
            activity,
            startTime: typeof child.startTime === "number" ? child.startTime : undefined,
            worktreePath: typeof child.worktree?.path === "string" ? child.worktree.path : undefined,
            model: typeof child.runtimePlan?.model === "string" ? child.runtimePlan.model : undefined,
          });
        }
      }
    }
  } catch {}

  // Tier 0b: subagent-activity/*.json sidecars ONLY under current encoded-cwd session dir
  for (const dirName of cwdEncodedDirs) {
    const artifactsDir = join(realRoot, dirName, "artifacts");
    const realArtifacts = isContainedUnderRoot(artifactsDir, realRoot);
    if (!realArtifacts) continue;
    let parentIds: string[];
    try {
      parentIds = readdirSync(realArtifacts);
    } catch {
      continue;
    }
    // Cap to newest 60 artifact dirs if huge
    const scanParents = parentIds.length > 60 ? parentIds.slice(-60) : parentIds;
    for (const parentId of scanParents) {
      const actDir = join(realArtifacts, parentId, "subagent-activity");
      let actFiles: string[];
      try {
        actFiles = readdirSync(actDir);
      } catch {
        continue;
      }
      for (const fname of actFiles) {
        if (!fname.endsWith(".json")) continue;
        const full = join(actDir, fname);
        try {
          const st = statSync(full);
          if (now - st.mtimeMs > windowMs) continue;
        } catch {
          continue;
        }
        const rec = readActivityJsonBounded(full, realRoot);
        if (!rec) continue;
        const childId = rec.runningChildId || fname.slice(0, -5);
        const prev = activityByChildId.get(childId);
        if (!prev || (rec.updatedAt ?? 0) >= (prev.updatedAt ?? 0)) {
          activityByChildId.set(childId, rec);
        }
      }
    }
  }

  return { herdrBySessionPath, activityByChildId };
}

function scanEncodedSessionDir(
  dirName: string,
  realRoot: string,
  cutoffMs: number,
  now: number,
  source: LiveSessionSource,
  out: Map<string, { path: string; mtimeMs: number; sizeBytes: number; source: LiveSessionSource }>,
): void {
  if (!dirName || dirName === "." || dirName === ".." || dirName.includes("/") || dirName.includes("\\")) return;
  const dirPath = join(realRoot, dirName);
  const preCached = dirScanCache.get(dirPath);
  if (
    source !== "cwd_dir"
    && preCached
    && preCached.coldSkipUntil !== undefined
    && now < preCached.coldSkipUntil
    && preCached.hotFiles.length === 0
  ) {
    return;
  }
  let realDir: string;
  let dirMtimeMs: number;
  try {
    const dLst = lstatSync(dirPath);
    if (dLst.isSymbolicLink()) {
      const resolved = isContainedUnderRoot(dirPath, realRoot);
      if (!resolved) return;
      const rSt = statSync(resolved);
      if (!rSt.isDirectory()) return;
      realDir = resolved;
      dirMtimeMs = rSt.mtimeMs;
    } else if (dLst.isDirectory()) {
      realDir = dirPath;
      dirMtimeMs = dLst.mtimeMs;
    } else {
      return;
    }
  } catch {
    if (source !== "cwd_dir") {
      dirScanCache.set(dirPath, {
        dirMtimeMs: 0,
        expiresAt: now + COLD_WORKTREE_SKIP_MS,
        coldSkipUntil: now + COLD_WORKTREE_SKIP_MS,
        missing: true,
        hotFiles: [],
      });
    }
    return;
  }

  const cached = dirScanCache.get(realDir);
  let candidates: string[];
  const fromCache = Boolean(cached && !cached.missing && cached.dirMtimeMs === dirMtimeMs && now < cached.expiresAt);
  if (fromCache) {
    candidates = cached!.hotFiles;
  } else {
    let names: string[];
    try {
      names = readdirSync(realDir);
    } catch {
      return;
    }
    const jsonls: string[] = [];
    for (const name of names) {
      if (name.endsWith(".jsonl") || name.toLowerCase().endsWith(".jsonl")) {
        jsonls.push(name);
      }
    }
    if (jsonls.length === 0) {
      if (dirScanCache.size >= DIR_SCAN_CACHE_MAX) {
        const oldest = dirScanCache.keys().next().value;
        if (oldest !== undefined) dirScanCache.delete(oldest);
      }
      dirScanCache.set(realDir, { dirMtimeMs, expiresAt: now + DIR_SCAN_CACHE_TTL_MS, hotFiles: [] });
      return;
    }

    if (jsonls.length > MAX_DIR_STAT_ALL) {
      const nonIso: string[] = [];
      const iso: string[] = [];
      const recentIsoCutoff = now - Math.max((now - cutoffMs) * 4, 24 * 3600_000);
      const recentIso: string[] = [];
      for (const n of jsonls) {
        if (ISO_FILENAME_RE.test(n)) {
          iso.push(n);
          const fMs = parseIsoFilenameMs(n);
          if (Number.isFinite(fMs) && fMs >= recentIsoCutoff) recentIso.push(n);
        } else {
          nonIso.push(n);
        }
      }
      if (recentIso.length >= RECENT_ISO_MIN_KEEP) {
        recentIso.sort();
        candidates = nonIso.concat(recentIso.slice(-RECENT_ISO_KEEP));
      } else {
        iso.sort();
        candidates = nonIso.concat(iso.slice(-Math.max(RECENT_ISO_MIN_KEEP, recentIso.length)));
      }
    } else {
      candidates = jsonls;
    }
  }

  const hotCutoffMs = now - Math.max((now - cutoffMs) * 2, 24 * 3600_000);
  const nextHotFiles: string[] = [];

  for (const fname of candidates) {
    const full = join(realDir, fname);
    try {
      const lst = lstatSync(full);
      if (lst.isSymbolicLink()) {
        const realFile = isContainedUnderRoot(full, realRoot);
        if (!realFile || !realFile.toLowerCase().endsWith(".jsonl")) continue;
        const st = statSync(realFile);
        if (!st.isFile()) continue;
        if (st.mtimeMs >= hotCutoffMs) nextHotFiles.push(fname);
        if (st.mtimeMs < cutoffMs) continue;
        if (!out.has(realFile)) {
          out.set(realFile, { path: realFile, mtimeMs: st.mtimeMs, sizeBytes: st.size, source });
        }
      } else if (lst.isFile()) {
        if (lst.mtimeMs >= hotCutoffMs) nextHotFiles.push(fname);
        if (lst.mtimeMs < cutoffMs) continue;
        if (!out.has(full)) {
          out.set(full, { path: full, mtimeMs: lst.mtimeMs, sizeBytes: lst.size, source });
        }
      }
    } catch {}
  }

  if (!fromCache) {
    if (dirScanCache.size >= DIR_SCAN_CACHE_MAX) {
      const oldest = dirScanCache.keys().next().value;
      if (oldest !== undefined) dirScanCache.delete(oldest);
    }
    const isColdEmpty = nextHotFiles.length === 0 && (now - dirMtimeMs) > 24 * 3600_000;
    dirScanCache.set(realDir, {
      dirMtimeMs,
      expiresAt: now + DIR_SCAN_CACHE_TTL_MS,
      ...(isColdEmpty ? { coldSkipUntil: now + COLD_WORKTREE_SKIP_MS } : {}),
      hotFiles: nextHotFiles,
    });
  }
}

function extractMutatedPathsFromToolCall(toolName: string, rawArgs: unknown): string[] {
  const name = toolName.toLowerCase();
  if (name !== "edit" && name !== "write") return [];
  const out: string[] = [];
  const pushPath = (raw: unknown) => {
    if (typeof raw !== "string") return;
    const p = raw.trim();
    if (!p) return;
    out.push(isSecretWorkspacePath(p) ? "[REDACTED_SECRET_PATH]" : redactSecretsText(p));
  };
  let argsObj: any = rawArgs;
  if (typeof argsObj === "string") {
    try { argsObj = JSON.parse(argsObj); } catch { argsObj = { input: argsObj }; }
  }
  if (!argsObj || typeof argsObj !== "object") return out;
  if (typeof argsObj.path === "string") pushPath(argsObj.path);
  if (typeof argsObj.file === "string") pushPath(argsObj.file);
  if (Array.isArray(argsObj.edits)) {
    for (const ed of argsObj.edits) {
      if (ed && typeof ed === "object") {
        pushPath(ed.file ?? ed.path);
      }
    }
  }
  if (typeof argsObj.input === "string") {
    for (const m of argsObj.input.matchAll(/^\[([^\]#\r\n]+)#[^\]]+\]/gm)) {
      if (m[1]) pushPath(m[1]);
    }
  }
  return out;
}

function inspectSessionHeadTail(
  filePath: string,
  sizeBytes: number,
): {
  id: string;
  cwd?: string;
  model?: string;
  turns: number;
  turnsEstimated: boolean;
  pendingTools: Array<{ id?: string; name: string; startedAtMs?: number }>;
  lastCompletedTool?: { name: string; status: "ok" | "error" };
  recentErrors: number;
  mutatedFiles: string[];
  lastEntryRole?: string;
  lastStopReason?: string;
  lastEntryTimestampMs?: number;
  firstEntryTimestampMs?: number;
  recentThinkingSummary: string;
  recentErrorPreviews: Array<{ tool: string; exitCode?: number; snippet: string }>;
} {
  let id = basename(filePath).replace(/\.jsonl$/i, "");
  let cwd: string | undefined;
  let model: string | undefined;
  let turns = 0;
  const turnsEstimated = sizeBytes > LIVE_TAIL_BYTES;
  let recentErrors = 0;
  let lastEntryRole: string | undefined;
  let lastStopReason: string | undefined;
  let lastEntryTimestampMs: number | undefined;
  let firstEntryTimestampMs: number | undefined;
  const recentThinkingSnippets: string[] = [];
  const recentErrorPreviews: Array<{ tool: string; exitCode?: number; snippet: string }> = [];
  const pendingMap = new Map<string, { id?: string; name: string; startedAtMs?: number }>();
  const pendingUnnamed: Array<{ name: string; startedAtMs?: number }> = [];
  const toolCallNamesById = new Map<string, string>();
  let lastCompletedTool: { name: string; status: "ok" | "error" } | undefined;
  const mutatedSet = new Set<string>();

  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");

    // 1. Read <= 4 KB head for session header & initial model
    const headLen = Math.min(sizeBytes, LIVE_HEAD_BYTES);
    if (headLen > 0) {
      const headBuf = Buffer.allocUnsafe(headLen);
      const nHead = readSync(fd, headBuf, 0, headLen, 0);
      const headLines = headBuf.subarray(0, nHead).toString("utf8").split("\n").slice(0, 12);
      for (const line of headLines) {
        if (!line.trim()) continue;
        let parsed: any;
        try { parsed = JSON.parse(line); } catch { continue; }
        if (parsed?.type === "session") {
          if (typeof parsed.id === "string" && parsed.id) id = parsed.id;
          if (typeof parsed.cwd === "string" && parsed.cwd) cwd = parsed.cwd;
          if (typeof parsed.timestamp === "string") {
            const headTs = Date.parse(parsed.timestamp);
            if (Number.isFinite(headTs) && firstEntryTimestampMs === undefined) firstEntryTimestampMs = headTs;
          }
        } else if (parsed?.type === "model_change" && !model) {
          const prov = typeof parsed.provider === "string" ? parsed.provider : "";
          const mod = typeof parsed.modelId === "string" ? parsed.modelId : "";
          if (mod) model = prov ? `${prov}/${mod}` : mod;
        }
      }
    }

    // 2. Read <= 64 KB tail (or full file when sizeBytes <= 65536) — ZERO full reads of huge transcripts!
    // If a single JSONL line exceeds 64 KB and yields 0 complete lines, widen tail step-wise up to 2 MB.
    const tailBudgets = [LIVE_TAIL_BYTES, 512 * 1024, 2 * 1024 * 1024];
    let parsedTailLines: string[] = [];
    for (const budget of tailBudgets) {
      const tailOffset = sizeBytes > budget ? sizeBytes - budget : 0;
      const tailLen = Math.min(sizeBytes, budget);
      if (tailLen <= 0) break;
      const tailBuf = Buffer.allocUnsafe(tailLen);
      const nTail = readSync(fd, tailBuf, 0, tailLen, tailOffset);
      let chunk = tailBuf.subarray(0, nTail).toString("utf8");
      if (tailOffset > 0) {
        const firstNl = chunk.indexOf("\n");
        chunk = firstNl >= 0 ? chunk.slice(firstNl + 1) : "";
      }
      const candidateLines = chunk.split(/\r?\n/).filter((l) => l.trim().length > 0);
      parsedTailLines = candidateLines;
      if (candidateLines.length > 0 || tailOffset === 0) break;
    }
    if (parsedTailLines.length > 0) {
      for (const rawLine of parsedTailLines) {
        if (!rawLine.trim()) continue;
        let entry: any;
        try { entry = JSON.parse(rawLine); } catch { continue; }
        if (entry?.type === "session") {
          if (typeof entry.id === "string" && entry.id) id = entry.id;
          if (typeof entry.cwd === "string" && entry.cwd) cwd = entry.cwd;
          continue;
        }
        if (entry?.type === "model_change") {
          const prov = typeof entry.provider === "string" ? entry.provider : "";
          const mod = typeof entry.modelId === "string" ? entry.modelId : "";
          if (mod) model = prov ? `${prov}/${mod}` : mod;
          continue;
        }
        if (entry?.type !== "message" || !entry.message) continue;
        const msg = entry.message;
        const role = String(msg.role ?? "");
        if (role === "system") continue;
        turns++;
        lastEntryRole = role;
        if (typeof msg.stopReason === "string") lastStopReason = msg.stopReason;
        else if (role !== "assistant") lastStopReason = undefined;
        const tsMs = typeof entry.timestamp === "string"
          ? Date.parse(entry.timestamp)
          : (typeof msg.timestamp === "number" ? msg.timestamp : NaN);
        if (Number.isFinite(tsMs)) lastEntryTimestampMs = tsMs;

        if (role === "assistant") {
          if (msg.stopReason === "error") recentErrors++;
          const think = extractMessageThinking(msg.content).trim();
          if (think) {
            recentThinkingSnippets.push(cleanSnippet(think, 180));
            if (recentThinkingSnippets.length > 3) recentThinkingSnippets.shift();
          }
          if (Array.isArray(msg.content)) {
            for (const block of msg.content) {
              if (block && block.type === "toolCall" && typeof block.name === "string") {
                const tcName = block.name;
                const tcId = typeof block.id === "string" && block.id ? block.id : undefined;
                if (tcId) {
                  toolCallNamesById.set(tcId, tcName);
                  pendingMap.set(tcId, { id: tcId, name: tcName, startedAtMs: Number.isFinite(tsMs) ? tsMs : undefined });
                } else {
                  pendingUnnamed.push({ name: tcName, startedAtMs: Number.isFinite(tsMs) ? tsMs : undefined });
                }
                for (const mp of extractMutatedPathsFromToolCall(tcName, block.arguments)) {
                  mutatedSet.add(mp);
                }
              }
            }
          }
        } else if (role === "toolResult") {
          const tcId = typeof msg.toolCallId === "string" ? msg.toolCallId : undefined;
          const resolvedName = String(msg.toolName || (tcId ? toolCallNamesById.get(tcId) : "") || "unknown");
          if (tcId && pendingMap.has(tcId)) {
            pendingMap.delete(tcId);
          } else if (!tcId && pendingUnnamed.length > 0) {
            const idx = pendingUnnamed.findIndex((p) => p.name === resolvedName);
            if (idx >= 0) pendingUnnamed.splice(idx, 1);
            else pendingUnnamed.shift();
          }
          const text = extractMessageText(msg.content);
          const exitCode = extractExitCode(msg, text);
          const isErr = Boolean(msg.isError) || (typeof exitCode === "number" && exitCode !== 0) || ERROR_TEXT_RE.test(text);
          if (isErr) {
            recentErrors++;
            recentErrorPreviews.push({
              tool: redactSecretsText(resolvedName),
              ...(typeof exitCode === "number" ? { exitCode } : {}),
              snippet: cleanSnippet(text, 200),
            });
            if (recentErrorPreviews.length > 5) recentErrorPreviews.shift();
          }
          lastCompletedTool = { name: resolvedName, status: isErr ? "error" : "ok" };
        }
      }
    }
  } catch {
    // Best-effort bounded read; return defaults on transient race
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }

  return {
    id,
    cwd,
    model,
    turns,
    turnsEstimated,
    pendingTools: [...pendingMap.values(), ...pendingUnnamed],
    lastCompletedTool,
    recentErrors,
    mutatedFiles: [...mutatedSet].slice(0, 30),
    lastEntryRole,
    lastStopReason,
    lastEntryTimestampMs,
    firstEntryTimestampMs,
    recentThinkingSummary: recentThinkingSnippets.join(" | ").slice(0, 420),
    recentErrorPreviews,
  };
}

const STATE_SORT_RANK: Record<LiveSessionState, number> = {
  TOOL_RUNNING: 0,
  PROVIDER_STALLED: 1,
  THINKING_SUSPECT: 2,
  STREAMING: 3,
  FAILED: 4,
  IDLE: 5,
  DONE: 6,
};

function formatAgeShort(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  const secs = Math.round(ms / 1_000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return `${mins}m${rem > 0 ? `${rem}s` : ""}`;
}

export function liveSessions(opts: LiveSessionsOptions = {}): LiveSessionsResult {
  const started = performance.now();
  const now = typeof opts.nowMs === "number" && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const root = defaultSessionsRoot(opts.rootDir ?? opts.sessionsDir);
  const realRoot = existsSync(root) ? realpathSync(root) : resolve(root);
  const cwd = resolve(opts.cwd || process.cwd());
  const windowMinutes = Math.max(1, Math.min(24 * 60, Number(opts.windowMinutes) || LIVE_DEFAULT_WINDOW_MINUTES));
  const windowMs = windowMinutes * 60_000;
  const cutoffMs = now - windowMs;
  const limit = Math.max(1, Math.min(200, Math.floor(Number(opts.limit) || 30)));
  const stuckThresholdMs = Math.max(5_000, Math.floor(Number(opts.stuckThresholdMs) || LIVE_DEFAULT_STUCK_THRESHOLD_MS));

  const cwdEncodedDirs = candidateEncodedDirNames(cwd);

  // Tier 0 (<0.5ms): Herdr in-process runtime + current cwd subagent-activity/*.json
  const { herdrBySessionPath, activityByChildId } = collectTier0Telemetry(realRoot, cwdEncodedDirs, windowMs, now);

  const candidates = new Map<string, { path: string; mtimeMs: number; sizeBytes: number; source: LiveSessionSource }>();

  for (const [sf, hint] of herdrBySessionPath.entries()) {
    try {
      const st = statSync(sf);
      if (st.isFile()) {
        candidates.set(sf, { path: sf, mtimeMs: st.mtimeMs, sizeBytes: st.size, source: "herdr_runtime" });
      }
    } catch {}
    if (hint.worktreePath) {
      for (const enc of candidateEncodedDirNames(hint.worktreePath)) {
        scanEncodedSessionDir(enc, realRoot, cutoffMs, now, "worktree_dir", candidates);
      }
    }
  }

  // Tier 1 (~2-5ms): Exact encoded cwd dir + cached sibling git worktree dirs
  const scannedEncoded = new Set<string>();
  for (const enc of cwdEncodedDirs) {
    scannedEncoded.add(enc);
    scanEncodedSessionDir(enc, realRoot, cutoffMs, now, "cwd_dir", candidates);
  }

  const worktreeEncodedDirs = discoverGitWorktreeEncodedDirs(cwd, now);
  for (const enc of worktreeEncodedDirs) {
    if (scannedEncoded.has(enc)) continue;
    scannedEncoded.add(enc);
    scanEncodedSessionDir(enc, realRoot, cutoffMs, now, "worktree_dir", candidates);
  }

  // Tier 2 (explicit opt-in only): global workspace scan with 5s dir cache
  if (opts.allWorkspaces === true && existsSync(realRoot)) {
    let topDirs: string[];
    const cachedGlobal = globalDirCache.get(realRoot);
    if (cachedGlobal && now < cachedGlobal.expiresAt) {
      topDirs = cachedGlobal.dirs;
    } else {
      try {
        topDirs = readdirSync(realRoot, { withFileTypes: true })
          .filter((e) => e.isDirectory())
          .map((e) => e.name);
      } catch {
        topDirs = [];
      }
      globalDirCache.set(realRoot, { expiresAt: now + GLOBAL_DIR_CACHE_TTL_MS, dirs: topDirs });
    }
    for (const dName of topDirs) {
      if (scannedEncoded.has(dName)) continue;
      scannedEncoded.add(dName);
      scanEncodedSessionDir(dName, realRoot, cutoffMs, now, "global_scan", candidates);
    }
  }

  // Bounded 4KB head + 64KB tail inspection for each discovered candidate (cached by mtime+size)
  const liveList: LiveSessionStatus[] = [];
  for (const cand of candidates.values()) {
    const cachedParse = headTailCache.get(cand.path);
    let info: ReturnType<typeof inspectSessionHeadTail>;
    if (cachedParse && cachedParse.mtimeMs === cand.mtimeMs && cachedParse.sizeBytes === cand.sizeBytes) {
      info = cachedParse.info;
    } else {
      info = inspectSessionHeadTail(cand.path, cand.sizeBytes);
      if (headTailCache.size >= HEAD_TAIL_CACHE_MAX) {
        const oldestKey = headTailCache.keys().next().value;
        if (oldestKey !== undefined) headTailCache.delete(oldestKey);
      }
      headTailCache.set(cand.path, { mtimeMs: cand.mtimeMs, sizeBytes: cand.sizeBytes, info });
    }
    const herdr = herdrBySessionPath.get(cand.path);
    const fname = basename(cand.path, ".jsonl");
    let activity = herdr?.activity ?? activityByChildId.get(info.id);
    if (!activity) {
      for (const [cid, act] of activityByChildId.entries()) {
        if (cid && (info.id === cid || fname.includes(cid))) {
          activity = act;
          break;
        }
      }
    }

    const jsonlAgeMs = Math.max(0, now - cand.mtimeMs);
    const activityAgeMs = activity && typeof activity.updatedAt === "number"
      ? Math.max(0, now - activity.updatedAt)
      : Infinity;
    const lastActivityAgeMs = Number.isFinite(activityAgeMs) ? Math.min(jsonlAgeMs, activityAgeMs) : jsonlAgeMs;

    const pendingNames = info.pendingTools.map((p) => redactSecretsText(p.name));
    const activityToolRunning = Boolean(
      activity
      && activity.phase === "active"
      && (activity.activeScope === "tool" || activity.toolActive === true),
    );
    if (activityToolRunning && activity?.toolName && pendingNames.length === 0) {
      pendingNames.push(redactSecretsText(activity.toolName));
    }

    let state: LiveSessionState;
    let stuckThinking = false;

    if (pendingNames.length > 0 || activityToolRunning) {
      state = "TOOL_RUNNING";
      stuckThinking = false;
    } else if (
      activity
      && activity.phase === "active"
      && activity.activeScope === "streaming"
      && activityAgeMs < LIVE_STREAMING_FRESH_MS
    ) {
      state = "STREAMING";
      stuckThinking = false;
    } else if (info.lastStopReason === "error" || info.lastStopReason === "aborted") {
      state = "FAILED";
      stuckThinking = false;
    } else if (activity && activity.phase === "done") {
      state = "DONE";
      stuckThinking = false;
    } else if (info.lastEntryRole === "toolResult" || info.lastEntryRole === "user") {
      const providerScope = Boolean(
        activity && (activity.activeScope === "provider" || activity.providerActive === true),
      );
      if (providerScope && jsonlAgeMs > stuckThresholdMs) {
        state = "PROVIDER_STALLED";
        stuckThinking = true;
      } else if (jsonlAgeMs > stuckThresholdMs) {
        state = "THINKING_SUSPECT";
        stuckThinking = true;
      } else {
        state = "STREAMING";
        stuckThinking = false;
      }
    } else if (info.lastEntryRole === "assistant") {
      state = jsonlAgeMs > LIVE_DONE_IDLE_MS ? "DONE" : "IDLE";
      stuckThinking = false;
    } else {
      state = jsonlAgeMs > LIVE_DONE_IDLE_MS ? "DONE" : "IDLE";
      stuckThinking = false;
    }

    let lastTool: LiveSessionLastTool | undefined;
    if (pendingNames.length > 0) {
      const newestPending = info.pendingTools[info.pendingTools.length - 1];
      const toolStart = activity?.toolStartedAt ?? newestPending?.startedAtMs;
      lastTool = {
        name: pendingNames[pendingNames.length - 1]!,
        status: "running",
        elapsedMs: typeof toolStart === "number" ? Math.max(0, now - toolStart) : jsonlAgeMs,
      };
    } else if (info.lastCompletedTool) {
      lastTool = {
        name: redactSecretsText(info.lastCompletedTool.name),
        status: info.lastCompletedTool.status,
      };
    } else if (activity?.toolName) {
      lastTool = {
        name: redactSecretsText(activity.toolName),
        status: activityToolRunning ? "running" : "ok",
      };
    }

    const resolvedCwd = info.cwd ?? herdr?.worktreePath;
    const resolvedModel = info.model ?? herdr?.model;
    liveList.push({
      id: redactSecretsText(info.id),
      ...(herdr?.name ? { name: redactSecretsText(herdr.name) } : {}),
      path: cand.path,
      ...(resolvedCwd ? { cwd: redactSecretsText(resolvedCwd) } : {}),
      ...(resolvedModel ? { model: redactSecretsText(resolvedModel) } : {}),
      state,
      turns: info.turns,
      turnsEstimated: info.turnsEstimated,
      ...(lastTool ? { lastTool } : {}),
      pendingTools: pendingNames,
      recentErrors: info.recentErrors,
      mutatedFiles: info.mutatedFiles,
      lastActivityAgeMs: Math.round(lastActivityAgeMs),
      stuckThinking,
      source: cand.source,
      sizeBytes: cand.sizeBytes,
    });
  }

  liveList.sort((a, b) =>
    (STATE_SORT_RANK[a.state] - STATE_SORT_RANK[b.state])
    || (a.lastActivityAgeMs - b.lastActivityAgeMs)
    || a.id.localeCompare(b.id),
  );

  const limited = liveList.slice(0, limit);
  const durationMs = Number((performance.now() - started).toFixed(2));

  const textLines: string[] = [
    `sessions.live (${limited.length}/${liveList.length} active within ${windowMinutes}m · ${durationMs}ms)`,
  ];
  for (const s of limited) {
    const label = s.name ? `${s.name} (${s.id.slice(0, 12)})` : s.id.slice(0, 18);
    const toolInfo = s.lastTool ? ` tool=${s.lastTool.name}:${s.lastTool.status}` : "";
    const stuckFlag = s.stuckThinking ? " [STUCK_THINKING]" : "";
    const errFlag = s.recentErrors > 0 ? ` errs=${s.recentErrors}` : "";
    const turnStr = s.turnsEstimated ? `~${s.turns}` : `${s.turns}`;
    textLines.push(
      `- [${s.state}] ${label} age=${formatAgeShort(s.lastActivityAgeMs)} turns=${turnStr}${toolInfo}${errFlag}${stuckFlag}`,
    );
  }

  return {
    ok: true,
    rootDir: realRoot,
    cwd: redactSecretsText(cwd),
    windowMinutes,
    durationMs,
    totalActive: liveList.length,
    sessions: limited,
    text: redactSecretsText(textLines.join("\n")),
  };
}

// ============================================================================
// v88: One-Shot 64 KB-Tail Peek (`sessions.peek`) & Turn-by-Turn X-Ray (`sessions.xray`)
// ============================================================================

export interface SessionPeekResult {
  ok: true;
  id: string;
  path: string;
  name?: string;
  cwd?: string;
  model?: string;
  status: LiveSessionState;
  elapsedSec: number;
  lastTool: LiveSessionLastTool | null;
  pendingTools: string[];
  mutatedFiles: string[];
  recentThinkingSummary: string;
  recentErrors: Array<{ tool: string; exitCode?: number; snippet: string }>;
  recentErrorCount: number;
  turns: number;
  turnsEstimated: boolean;
  durationMs: number;
  note: string;
}

/**
 * One-shot `<15ms` 64 KB-tail early-framing check on a running or recent session.
 * Strictly intended as an occasional one-shot sanity check on long-running children — never a polling loop!
 */
export function peekSession(
  pathOrId: string,
  opts: { rootDir?: string; cwd?: string; nowMs?: number } = {},
): SessionPeekResult {
  const started = performance.now();
  const now = typeof opts.nowMs === "number" && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const rawTarget = String(pathOrId ?? "").trim();
  if (!rawTarget) throw new Error("sessions.peek requires a session name, id, or path");

  let filePath: string | undefined;
  let matchedName: string | undefined;
  try {
    filePath = resolveSessionFile(rawTarget, { rootDir: opts.rootDir, cwd: opts.cwd });
  } catch {
    // Also match running/recent subagent name via liveSessions() when caller passes a friendly agent slug
    const live = liveSessions({
      cwd: opts.cwd,
      rootDir: opts.rootDir,
      windowMinutes: 120,
      limit: 50,
      allWorkspaces: true,
      nowMs: now,
    });
    const lower = rawTarget.toLowerCase();
    const hit = live.sessions.find((s) =>
      (s.name && s.name.toLowerCase() === lower)
      || (s.name && s.name.toLowerCase().includes(lower))
      || s.id.toLowerCase().startsWith(lower),
    );
    if (hit) {
      filePath = hit.path;
      matchedName = hit.name;
    }
  }
  if (!filePath) throw new Error(`Session not found: ${rawTarget}`);

  const st = statSync(filePath);
  const info = inspectSessionHeadTail(filePath, st.size);
  const jsonlAgeMs = Math.max(0, now - st.mtimeMs);
  const pendingNames = info.pendingTools.map((p) => redactSecretsText(p.name));

  let status: LiveSessionState;
  if (pendingNames.length > 0) {
    status = "TOOL_RUNNING";
  } else if (info.lastStopReason === "error" || info.lastStopReason === "aborted") {
    status = "FAILED";
  } else if (info.lastEntryRole === "toolResult" || info.lastEntryRole === "user") {
    status = jsonlAgeMs > LIVE_DEFAULT_STUCK_THRESHOLD_MS ? "THINKING_SUSPECT" : "STREAMING";
  } else {
    status = jsonlAgeMs > LIVE_DONE_IDLE_MS ? "DONE" : "IDLE";
  }

  let lastTool: LiveSessionLastTool | null = null;
  if (pendingNames.length > 0) {
    const newestPending = info.pendingTools[info.pendingTools.length - 1];
    lastTool = {
      name: pendingNames[pendingNames.length - 1]!,
      status: "running",
      elapsedMs: typeof newestPending?.startedAtMs === "number" ? Math.max(0, now - newestPending.startedAtMs) : Math.round(jsonlAgeMs),
    };
  } else if (info.lastCompletedTool) {
    lastTool = {
      name: redactSecretsText(info.lastCompletedTool.name),
      status: info.lastCompletedTool.status,
    };
  }

  const startTs = info.firstEntryTimestampMs ?? st.birthtimeMs ?? st.mtimeMs;
  const endTs = status === "DONE" || status === "FAILED"
    ? (info.lastEntryTimestampMs ?? st.mtimeMs)
    : now;
  const elapsedSec = Math.max(0, Math.round((endTs - startTs) / 1000));

  return {
    ok: true,
    id: redactSecretsText(info.id),
    path: filePath,
    ...(matchedName ? { name: redactSecretsText(matchedName) } : {}),
    ...(info.cwd ? { cwd: redactSecretsText(info.cwd) } : {}),
    ...(info.model ? { model: redactSecretsText(info.model) } : {}),
    status,
    elapsedSec,
    lastTool,
    pendingTools: pendingNames,
    mutatedFiles: info.mutatedFiles,
    recentThinkingSummary: info.recentThinkingSummary,
    recentErrors: info.recentErrorPreviews,
    recentErrorCount: info.recentErrors,
    turns: info.turns,
    turnsEstimated: info.turnsEstimated,
    durationMs: Number((performance.now() - started).toFixed(2)),
    note: "One-shot 64KB-tail early-framing check (never call in a polling loop).",
  };
}

const XRAY_SHIFT_RE = /\b(?:wait|actually|hold\s+on|however|but\s+wait|caveat|risk|fragile|unsure|not\s+sure|might\s+break|didn't\s+verify|haven't\s+tested|untested|edge[- ]?case|skipped|compromise|shortcut|warning|concern|concern:|doubt|flaky|workaround|careful)\b/i;
const XRAY_STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "are", "was", "were", "have", "has",
  "not", "but", "will", "would", "should", "could", "might", "about", "into", "just", "only",
  "wait", "actually", "however", "there", "their", "they", "them", "then", "than", "when",
  "where", "which", "what", "still", "need", "needs", "check", "make", "sure", "here",
]);

function extractThinkingShiftSentences(thinking: string): string[] {
  if (!thinking) return [];
  const rawParts = thinking
    .split(/(?<=[.!?\n])\s+/)
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter((s) => s.length >= 12);
  const hits: string[] = [];
  for (const part of rawParts) {
    if (XRAY_SHIFT_RE.test(part)) {
      hits.push(cleanSnippet(part, 240));
      if (hits.length >= 4) break;
    }
  }
  return hits;
}

function caveatMentionedInReply(caveatSentence: string, replyText: string): boolean {
  const replyLower = replyText.toLowerCase();
  if (!replyLower.trim()) return false;
  const tokens = [...new Set(
    (caveatSentence.toLowerCase().match(/[a-z0-9_.-]{4,}/g) ?? [])
      .filter((t) => !XRAY_STOPWORDS.has(t)),
  )];
  if (tokens.length === 0) return false;
  let matched = 0;
  for (const t of tokens) {
    if (replyLower.includes(t)) matched++;
  }
  return matched >= Math.min(2, tokens.length);
}

export interface SessionXrayTurn {
  turn: number;
  line: number;
  role: string;
  timestamp?: string;
  thinkingSummary?: string;
  thinking?: string;
  thinkingShifts?: string[];
  omittedCaveats?: string[];
  replyPreview: string;
  finalText: string;
  toolCalls?: Array<{ name: string; argsPreview: string }>;
  mutatedFiles?: string[];
  errors?: Array<{ toolName: string; exitCode?: number; snippet: string }>;
  toolErrors: Array<{ toolName: string; exitCode?: number; snippet: string }>;
  hookInjections: string[];
}

export interface SessionXrayResult {
  ok: true;
  id: string;
  path: string;
  cwd?: string;
  model?: string;
  totalTurns: number;
  turns: SessionXrayTurn[];
  thinkingShifts: Array<{ turn: number; snippet: string }>;
  omittedCaveats: Array<{ turn: number; thinkingExcerpt: string; replyMentioned: false }>;
  toolErrors: SessionErrorEntry[];
  mutatedFiles: string[];
  finalReplyPreview: string;
}

/**
 * Clean 1-call turn-by-turn forensic X-Ray extracting `<thinking>` shifts,
 * hesitations/caveats omitted from the assistant's final reply, tool errors, and mutated files.
 */
export function xraySession(
  pathOrId: string,
  opts: { from?: number; to?: number; limit?: number; maxChars?: number; rootDir?: string; cwd?: string } = {},
): SessionXrayResult {
  let filePath: string;
  try {
    filePath = resolveSessionFile(pathOrId, { rootDir: opts.rootDir, cwd: opts.cwd });
  } catch (err) {
    // Fall back to liveSessions name lookup for agent slugs
    const live = liveSessions({ cwd: opts.cwd, rootDir: opts.rootDir, windowMinutes: 24 * 60, limit: 80, allWorkspaces: true });
    const lower = String(pathOrId ?? "").trim().toLowerCase();
    const hit = live.sessions.find((s) =>
      (s.name && s.name.toLowerCase() === lower)
      || (s.name && s.name.toLowerCase().includes(lower))
      || s.id.toLowerCase().startsWith(lower),
    );
    if (!hit) throw err;
    filePath = hit.path;
  }

  const { iter } = iterateSessionLines(filePath);
  const from = Math.max(1, Math.floor(Number(opts.from) || 1));
  const limit = Math.max(1, Math.min(200, Math.floor(Number(opts.limit) || 60)));
  const to = opts.to !== undefined ? Math.max(from, Math.floor(Number(opts.to))) : Number.MAX_SAFE_INTEGER;
  const maxChars = Math.max(80, Math.min(4000, Math.floor(Number(opts.maxChars) || 400)));

  let id = basename(filePath).replace(/\.jsonl$/i, "");
  let cwd: string | undefined;
  let model: string | undefined;
  let turnIdx = 0;
  let finalReplyFull = "";
  const toolCallNamesById = new Map<string, string>();
  const assistantTurnRecByCallId = new Map<string, SessionXrayTurn>();
  const allMutated = new Set<string>();
  const allErrors: SessionErrorEntry[] = [];
  const allShifts: Array<{ turn: number; snippet: string }> = [];
  const allOmittedCaveats: Array<{ turn: number; thinkingExcerpt: string; replyMentioned: false }> = [];
  const xrayTurns: SessionXrayTurn[] = [];
  const assistantTurnRecords: Array<{ turn: number; replyText: string; shiftSentences: string[]; record?: SessionXrayTurn }> = [];

  for (const [i, rawLine] of iter) {
    if (!rawLine.trim()) continue;
    let entry: any;
    try { entry = JSON.parse(rawLine); } catch { continue; }
    if (entry?.type === "session") {
      if (typeof entry.id === "string" && entry.id) id = entry.id;
      if (typeof entry.cwd === "string" && entry.cwd) cwd = entry.cwd;
      continue;
    }
    if (entry?.type === "model_change") {
      const prov = typeof entry.provider === "string" ? entry.provider : "";
      const mod = typeof entry.modelId === "string" ? entry.modelId : "";
      if (mod) model = prov ? `${prov}/${mod}` : mod;
      continue;
    }
    if (entry?.type === "custom" && typeof entry.content === "string") {
      const lastTurn = xrayTurns[xrayTurns.length - 1];
      if (lastTurn) {
        const inj = cleanSnippet(entry.content, 200);
        if (inj && !lastTurn.hookInjections.includes(inj) && lastTurn.hookInjections.length < 8) {
          lastTurn.hookInjections.push(inj);
        }
      }
      continue;
    }
    if (entry?.type !== "message" || !entry.message) continue;
    const msg = entry.message;
    const role = String(msg.role ?? "");
    if (role === "system") continue;
    turnIdx++;

    const text = extractMessageText(msg.content);
    const hookHits = extractHookInjectionsFromText(text);
    const inRange = turnIdx >= from && turnIdx <= to;
    let turnRec: SessionXrayTurn | undefined;
    if (inRange && xrayTurns.length < limit) {
      const cleanText = cleanSnippet(text, maxChars);
      turnRec = {
        turn: turnIdx,
        line: i + 1,
        role,
        ...(typeof entry.timestamp === "string" ? { timestamp: entry.timestamp } : {}),
        replyPreview: cleanText,
        finalText: cleanText,
        toolErrors: [],
        hookInjections: [...hookHits],
      };
      xrayTurns.push(turnRec);
    }

    if (role === "assistant") {
      if (text.trim()) finalReplyFull = text;
      const thinking = extractMessageThinking(msg.content);
      const shiftSentences = extractThinkingShiftSentences(thinking);
      for (const s of shiftSentences) {
        if (allShifts.length < 40) allShifts.push({ turn: turnIdx, snippet: s });
      }
      const turnMutated: string[] = [];
      const calls: Array<{ name: string; argsPreview: string }> = [];
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block?.type === "toolCall" && typeof block.name === "string") {
            if (typeof block.id === "string") {
              toolCallNamesById.set(block.id, block.name);
              if (turnRec) assistantTurnRecByCallId.set(block.id, turnRec);
            }
            calls.push({
              name: block.name,
              argsPreview: cleanSnippet(typeof block.arguments === "string" ? block.arguments : JSON.stringify(block.arguments ?? {}), 160),
            });
            for (const mp of extractMutatedPathsFromToolCall(block.name, block.arguments)) {
              allMutated.add(mp);
              if (!turnMutated.includes(mp)) turnMutated.push(mp);
            }
          }
        }
      }
      if (turnRec) {
        if (thinking) {
          const cleanThinking = cleanSnippet(thinking, maxChars);
          turnRec.thinkingSummary = cleanThinking;
          turnRec.thinking = cleanThinking;
        }
        if (shiftSentences.length > 0) turnRec.thinkingShifts = shiftSentences;
        if (calls.length > 0) turnRec.toolCalls = calls;
        if (turnMutated.length > 0) turnRec.mutatedFiles = turnMutated;
      }
      assistantTurnRecords.push({ turn: turnIdx, replyText: text, shiftSentences, record: turnRec });
    } else if (role === "toolResult") {
      const toolName = String(msg.toolName || (msg.toolCallId ? toolCallNamesById.get(msg.toolCallId) : "") || "unknown");
      const exitCode = extractExitCode(msg, text, toolName);
      const isErr = Boolean(msg.isError)
        || (typeof exitCode === "number" && exitCode !== 0)
        || (!msg.isError && exitCode === undefined && isErrorTextEligibleTool(toolName) && ERROR_TEXT_RE.test(text));
      const ownerAssistantTurn = typeof msg.toolCallId === "string" ? assistantTurnRecByCallId.get(msg.toolCallId) : undefined;
      if (ownerAssistantTurn && hookHits.length > 0) {
        for (const h of hookHits) {
          if (!ownerAssistantTurn.hookInjections.includes(h) && ownerAssistantTurn.hookInjections.length < 8) {
            ownerAssistantTurn.hookInjections.push(h);
          }
        }
      }
      if (isErr) {
        const snippet = cleanSnippet(text, 300);
        if (allErrors.length < 40) {
          allErrors.push({
            line: i + 1,
            turn: turnIdx,
            toolName: redactSecretsText(toolName),
            ...(typeof msg.toolCallId === "string" ? { toolCallId: msg.toolCallId } : {}),
            ...(typeof exitCode === "number" ? { exitCode } : {}),
            isError: Boolean(msg.isError),
            snippet,
          });
        }
        const errSummary = {
          toolName: redactSecretsText(toolName),
          ...(typeof exitCode === "number" ? { exitCode } : {}),
          snippet,
        };
        if (turnRec) {
          (turnRec.errors ??= []).push(errSummary);
          turnRec.toolErrors.push(errSummary);
        }
        if (ownerAssistantTurn && ownerAssistantTurn !== turnRec) {
          ownerAssistantTurn.toolErrors.push(errSummary);
        }
      }
    }
  }

  // Compare thinking caveats against both the turn's reply and the session's final assistant reply
  for (const a of assistantTurnRecords) {
    if (a.shiftSentences.length === 0) continue;
    const combinedReply = `${a.replyText}\n${finalReplyFull}`;
    const omitted: string[] = [];
    for (const s of a.shiftSentences) {
      if (!caveatMentionedInReply(s, combinedReply)) {
        omitted.push(s);
        if (allOmittedCaveats.length < 25) {
          allOmittedCaveats.push({ turn: a.turn, thinkingExcerpt: s, replyMentioned: false });
        }
      }
    }
    if (omitted.length > 0 && a.record) {
      a.record.omittedCaveats = omitted;
    }
  }

  return {
    ok: true,
    id: redactSecretsText(id),
    path: filePath,
    ...(cwd ? { cwd: redactSecretsText(cwd) } : {}),
    ...(model ? { model: redactSecretsText(model) } : {}),
    totalTurns: turnIdx,
    turns: xrayTurns,
    thinkingShifts: allShifts,
    omittedCaveats: allOmittedCaveats,
    toolErrors: allErrors,
    mutatedFiles: [...allMutated],
    finalReplyPreview: cleanSnippet(finalReplyFull, 500),
  };
}
