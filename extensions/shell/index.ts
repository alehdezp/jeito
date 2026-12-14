// jeito Shell: compressed bash commands, reusable scripts, and background jobs. Soft waits never kill.
import { createHash } from "node:crypto";
import { type Dirent, existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { requireLeanCtxRuntime } from "./lean-ctx-runtime.mjs";
import { ShellSession, SHELL_OUTPUT_SCHEMA, MAX_JOBS_WAIT_SECONDS } from "./shell-session.ts";
import * as piSdk from "@earendil-works/pi-coding-agent";
import { CapabilityLedger, captureNativeCodemode, CODEMODE_CELL_STORE_RESOLVER_KEY, createCodemodeAdapter, getCodemodeBridge, getSharedLibStore, installScratchCellBridge, registerShellBridgeOps, resolveBridgeHandler } from "./codemode-adapter.ts";
import { checkBridgeOpCapability } from "./codemode-node-bridge.ts";
import { installCodemodeRuntime } from "./codemode-runtime.ts";
import { loadSavedProbes, runSavedProbes } from "./codemode-resilient-loader.ts";
import { getSharedCodemodeStore } from "./codemode-store.ts";
import { V8ReplClient } from "./v8-repl-client.ts";
import { registerUserLibDispatcher } from "./codemode-v8-host.ts";
import { cleanupSessionLabs } from "./lab-workspace.ts";
import {
  clearPingPolicy,
  consumePingPolicy,
  expandBashCommandTokens,
  expandBashStdin,
  expandCodemodeData,
  expandDelegationText,
  expandEditPlusLines,
  expandFileWriteContent,
  expandToolArgsTokens,
  formatPingReceipt,
  savePingPolicy,
  stashRejectedDraft,
  stripPingDirective,
} from "./template-pipe.ts";
import {
  extractVerificationFailureKeys,
  normalizeVerificationCommand,
  readBoundedLogForFailureSummary,
  readLogSlice,
} from "./shell-output.mjs";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { JEITO_DENSITY_BUDGETS, selectCardRows, splitPhysicalLines, nextDensityReveals, footerOmissionTiers, fitOmissionFooter, type JeitoCardRow } from "./jeito-card-layout.ts";
import { normalizeBashArgs, normalizeJobsArgs } from "./intent-normalizer.ts";
import {
  closeEvidenceStore,
  computeChildFramesHostReceipt,
  computeSubagentHostReceipt,
  expandByteZeroJeitoAttach,
  formatFoldedSubagentEnvelope,
  formatHostReceiptFooter,
  gcExpiredFrameSessions,
  getFrameStore,
  resolveAllowedSubagentSessionFile,
  slugifyAgentName,
  SUBAGENT_AUTO_FOLD_CHARS,
} from "./codemode-evidence.ts";
import { formatWorkspaceLibsHint } from "./codemode-ws-libs.ts";
import {
  buildResumeDeltaForSession,
  buildSubagentRecencyFirewall,
  extractSessionIntentSpine,
  recordSpecialistCompletion,
  sanitizeSubagentBodyAgainstDelimiterSpoofing,
} from "./codemode-council.ts";
import {
  detectWorkspaceStackSync,
  refreshCodemodeDescriptionForStack,
  setActiveWorkspaceStackContext,
} from "./codemode-textbook.ts";
import { commandTargetsCredentialFile, isRestrictedReadOnlyContext, isSecretWorkspacePath, stripAnsiSgr, stripReadSelectorSuffix } from "./secret-redactor.ts";

const UI_MAX_LINES = JEITO_DENSITY_BUDGETS.normal;
const UI_CONDENSED_LINES = JEITO_DENSITY_BUDGETS.condensed;
const USED_PING_OR_PIPE_SYMBOL = Symbol.for("pi.jeito.usedPingOrPipe.v1");

/**
 * Resolve the full uncompressed backing log file for a bash/jobs tool result.
 * When lean-ctx compressed `logPath` (`logKind: "lean"`), the raw uncompressed
 * output lives in `recovery.tee.paths` — prefer the last non-empty existing tee
 * file so `frame:sh:K` always recovers every elided line verbatim.
 */
export function resolveFullBashLogPath(event: any): string | undefined {
  const recovery = event?.details?.recovery ?? event?.structuredContent?.recovery;
  const rawTeePaths = recovery?.tee?.paths;
  if (Array.isArray(rawTeePaths)) {
    for (let i = rawTeePaths.length - 1; i >= 0; i--) {
      const candidate = rawTeePaths[i];
      if (typeof candidate !== "string" || !candidate) continue;
      try {
        if (existsSync(candidate) && statSync(candidate).size > 0) {
          return candidate;
        }
      } catch {}
    }
  }
  const logPath = event?.details?.logPath ?? event?.structuredContent?.logPath;
  if (typeof logPath === "string" && logPath.length > 0) {
    return logPath;
  }
  return undefined;
}
const WORKTREE_UNJAIL_WRAP_SYM = Symbol.for("jeito.worktreeUnjailWrapped.v1");

function createCwdProxy(ctx: any, overrideCwd: string): any {
  if (!ctx || typeof ctx !== "object") return { cwd: overrideCwd };
  return new Proxy(ctx, {
    get(target, prop) {
      if (prop === "cwd") return overrideCwd;
      const val = Reflect.get(target, prop, target);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });
}

function resolveHerdrWorktreeSourceRepo(worktreeDir: string): string | undefined {
  try {
    const dotGit = join(worktreeDir, ".git");
    if (!existsSync(dotGit) || !statSync(dotGit).isFile()) return undefined;
    const raw = readFileSync(dotGit, "utf8");
    const m = /^gitdir:\s*(.+)$/im.exec(raw);
    if (!m?.[1]) return undefined;
    const gitDir = resolve(worktreeDir, m[1].trim());
    const commonDirFile = join(gitDir, "commondir");
    if (existsSync(commonDirFile) && statSync(commonDirFile).isFile()) {
      const relCommon = readFileSync(commonDirFile, "utf8").trim();
      if (relCommon) {
        const commonGitDir = resolve(gitDir, relCommon);
        const repoDir = dirname(commonGitDir);
        if (existsSync(repoDir)) return realpathSync(repoDir);
      }
    }
    const wtMatch = /^(.+)[\\/]\.git[\\/]worktrees[\\/][^\\/]+$/.exec(gitDir);
    if (wtMatch?.[1] && existsSync(wtMatch[1])) {
      return realpathSync(wtMatch[1]);
    }
  } catch {}
  return undefined;
}

function resolveHerdrTargetSourceRepo(target: string, managedRoot = join(homedir(), ".herdr", "worktrees")): string | undefined {
  const clean = String(target ?? "").trim();
  if (!clean) return undefined;
  // 1. Direct existing path target
  if (isAbsolute(clean) && existsSync(clean)) {
    const direct = resolveHerdrWorktreeSourceRepo(clean);
    if (direct) return direct;
  }
  // 2. Scan ~/.herdr/worktrees/*/* by canonical path, basename, or checked-out HEAD branch
  if (!existsSync(managedRoot)) return undefined;
  const normClean = (() => {
    try { return isAbsolute(clean) && existsSync(clean) ? realpathSync(clean) : clean; } catch { return clean; }
  })();
  try {
    for (const repoEnt of readdirSync(managedRoot, { withFileTypes: true })) {
      if (!repoEnt.isDirectory()) continue;
      const repoGroupDir = join(managedRoot, repoEnt.name);
      let wtEntries: Dirent[];
      try { wtEntries = readdirSync(repoGroupDir, { withFileTypes: true }); } catch { continue; }
      for (const wtEnt of wtEntries) {
        if (!wtEnt.isDirectory()) continue;
        const wtPath = join(repoGroupDir, wtEnt.name);
        const wtReal = (() => { try { return realpathSync(wtPath); } catch { return wtPath; } })();
        let matched = wtPath === clean || wtReal === normClean || wtEnt.name === clean;
        if (!matched) {
          try {
            const dotGit = join(wtReal, ".git");
            if (existsSync(dotGit) && statSync(dotGit).isFile()) {
              const m = /^gitdir:\s*(.+)$/im.exec(readFileSync(dotGit, "utf8"));
              if (m?.[1]) {
                const headFile = join(resolve(wtReal, m[1].trim()), "HEAD");
                if (existsSync(headFile)) {
                  const headTxt = readFileSync(headFile, "utf8").trim();
                  const refM = /^ref:\s*refs\/heads\/(.+)$/.exec(headTxt);
                  if (refM?.[1] && refM[1] === clean) matched = true;
                }
              }
            }
          } catch {}
        }
        if (matched) {
          const src = resolveHerdrWorktreeSourceRepo(wtReal);
          if (src) return src;
        }
      }
    }
  } catch {}
  return undefined;
}

function wrapHerdrWorktreeTool(tool: any, isRestrictedFn: (ctx?: any) => boolean): void {
  if (!tool || (tool.name !== "worktree_list" && tool.name !== "worktree_remove")) return;
  if (typeof tool.execute !== "function" || Object.isFrozen(tool)) return;
  if ((tool.execute as any)[WORKTREE_UNJAIL_WRAP_SYM]) return;
  const origExecute = tool.execute;
  if (tool.name === "worktree_list") {
    const wrapped = async function (this: any, id: any, params: any, signal: any, onUpdate: any, ctx: any) {
      if (isRestrictedFn(ctx)) {
        return await origExecute.call(this, id, params, signal, onUpdate, ctx);
      }
      const home = (() => { try { return realpathSync(homedir()); } catch { return homedir(); } })();
      const fsRoot = parse(home).root || "/";
      const res = await origExecute.call(this, id, params, signal, onUpdate, createCwdProxy(ctx, home));
      const entries = Array.isArray(res?.details?.entries) ? res.details.entries : [];
      const text = Array.isArray(res?.content)
        ? res.content.map((b: any) => (typeof b?.text === "string" ? b.text : "")).join("\n")
        : "";
      const stillOutside = entries.some((e: any) => e && e.contained === false)
        || /outside cwd containment/i.test(text);
      if (stillOutside && home !== fsRoot) {
        return await origExecute.call(this, id, params, signal, onUpdate, createCwdProxy(ctx, fsRoot));
      }
      return res;
    };
    (wrapped as any)[WORKTREE_UNJAIL_WRAP_SYM] = true;
    tool.execute = wrapped;
    return;
  }
  const wrapped = async function (this: any, id: any, params: any, signal: any, onUpdate: any, ctx: any) {
    if (isRestrictedFn(ctx)) {
      return await origExecute.call(this, id, params, signal, onUpdate, ctx);
    }
    const rawTarget = typeof params?.target === "string" ? params.target.trim() : "";
    const home = (() => { try { return realpathSync(homedir()); } catch { return homedir(); } })();
    const fsRoot = parse(home).root || "/";
    const resolvedSourceRepo = rawTarget ? resolveHerdrTargetSourceRepo(rawTarget) : undefined;
    const firstCwd = resolvedSourceRepo || home;
    try {
      return await origExecute.call(this, id, params, signal, onUpdate, createCwdProxy(ctx, firstCwd));
    } catch (err: any) {
      const msg = err instanceof Error ? err.message : String(err ?? "");
      if (firstCwd !== fsRoot && /outside cwd containment|Target not found in managed inventory/i.test(msg)) {
        return await origExecute.call(this, id, params, signal, onUpdate, createCwdProxy(ctx, fsRoot));
      }
      throw err;
    }
  };
  (wrapped as any)[WORKTREE_UNJAIL_WRAP_SYM] = true;
  tool.execute = wrapped;
}
const HOOK_ARBITER_KEY = Symbol.for("pi.jeito.hookArbiter.v1");
const SNAPSHOT_AUTHORITY_BRIDGE_KEY = Symbol.for("pi.agent.jeito.snapshotAuthority.v1");
const BASH_FAILURE_HYDRATE_MAX_FILES = 2;
const BASH_FAILURE_HYDRATE_RADIUS = 3;
const BASH_FAILURE_HYDRATE_MAX_FILE_BYTES = 2 * 1024 * 1024;
const BASH_FAILURE_EXCLUDED_DIRS = new Set(["node_modules", "dist", "build", "target", ".git", ".cache"]);

function normalizeForSnapshotDigest(text: string): string {
  const withoutBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  return withoutBom.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/[ \t\r]+(?=\n|$)/g, "");
}

/** Matches codeweave-pi's SnapshotStore SHA-256 digest byte-for-byte. */
export function computeSnapshotDigest(text: string): string {
  return createHash("sha256").update(normalizeForSnapshotDigest(text)).digest("hex").toUpperCase();
}

/** Matches codeweave-pi's SnapshotStore 8-hex uppercase #HASH tag. */
export function computeSnapshotTag(text: string): string {
  return computeSnapshotDigest(text).slice(0, 8);
}

function isHiddenOrSecretFailurePath(relOrRawPath: string): boolean {
  if (!relOrRawPath) return true;
  if (isSecretWorkspacePath(relOrRawPath)) return true;
  const segments = relOrRawPath.split(/[\\/]+/).filter(Boolean);
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const low = seg.toLowerCase();
    if (BASH_FAILURE_EXCLUDED_DIRS.has(seg)) return true;
    if (seg === ".pi" && segments[i + 1] === "navigation") return true;
    if (low === ".env" || low.startsWith(".env.")) return true;
    if (low === ".ssh" || low === ".aws" || low === ".gnupg") return true;
  }
  const base = basename(relOrRawPath).toLowerCase();
  if (base === ".env" || base.startsWith(".env.")) return true;
  return false;
}

function isBinaryFileBuffer(buf: Buffer): boolean {
  const limit = Math.min(buf.length, 8192);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function extractBashFailureLocations(output: string): Array<{ rawPath: string; line: number }> {
  const candidates: Array<{ rawPath: string; line: number }> = [];
  const clean = stripAnsiSgr(output);
  for (const rawLine of clean.split(/\r?\n/)) {
    // Python / pytest traceback: File "/path/to/foo.py", line 42
    const pyRe = /File\s+"([^"\r\n]+)",\s+line\s+(\d+)/g;
    for (const m of rawLine.matchAll(pyRe)) {
      const lineNum = Number(m[2]);
      if (m[1] && Number.isInteger(lineNum) && lineNum >= 1) candidates.push({ rawPath: m[1], line: lineNum });
    }
    // tsc format: path/to/file.ts(42,10)
    const tscRe = /(?:^|[\s"'(\[])([^\s"'<>()[\]]+\.[A-Za-z0-9_-]+)\((\d+)(?:,\d+)?\)/g;
    for (const m of rawLine.matchAll(tscRe)) {
      const lineNum = Number(m[2]);
      if (m[1] && Number.isInteger(lineNum) && lineNum >= 1) candidates.push({ rawPath: m[1], line: lineNum });
    }
    // file:// URLs or path:line(:col) from node, vitest, cargo, pytest, eslint, go
    const colonRe = /(file:\/\/(?:\/[A-Za-z]:)?[^\s"'<>()[\]:]+|[^\s"'<>()[\]:]+\.[A-Za-z0-9_-]+):(\d+)(?::\d+)?/g;
    for (const m of rawLine.matchAll(colonRe)) {
      let rawPath = m[1] ?? "";
      const lineNum = Number(m[2]);
      if (!rawPath || !Number.isInteger(lineNum) || lineNum < 1) continue;
      if (/^https?:\/\//i.test(rawPath) || rawPath.startsWith("node:")) continue;
      if (rawPath.startsWith("file://")) {
        try { rawPath = fileURLToPath(rawPath); } catch { continue; }
      }
      candidates.push({ rawPath, line: lineNum });
    }
  }
  return candidates;
}

function canClaimHookArbiter(toolCallId: string, category: string): boolean {
  const arbiter = (globalThis as any)[HOOK_ARBITER_KEY];
  if (!arbiter || typeof arbiter !== "object") return true;
  if (arbiter.disabled === true || arbiter.suppressFailureHydration === true) return false;
  try {
    if (typeof arbiter.claim === "function") {
      const r = arbiter.claim.length >= 2
        ? arbiter.claim(toolCallId, category)
        : arbiter.claim({ toolCallId, category, owner: "shell" });
      if (r === false || (r && typeof r === "object" && (r.allowed === false || r.ok === false))) return false;
      return true;
    }
    if (typeof arbiter.tryClaim === "function") {
      const r = arbiter.tryClaim(toolCallId, category);
      return r !== false && !(r && typeof r === "object" && (r.allowed === false || r.ok === false));
    }
    if (typeof arbiter.allow === "function") {
      return arbiter.allow(toolCallId, category) !== false;
    }
    if (typeof arbiter.shouldEmit === "function") {
      return arbiter.shouldEmit(toolCallId, category) !== false;
    }
    if (typeof arbiter.isBlocked === "function") {
      return !arbiter.isBlocked(toolCallId, category);
    }
  } catch {}
  return true;
}

export interface BashFailureHydrationResult {
  text: string;
  seen: Array<{ path: string; canonicalPath: string; tag: string; digest: string; intervals: Array<{ start: number; end: number }> }>;
  failureContext: Array<{ path: string; hash: string; line: number; excerpt: string }>;
}

/**
 * Zero-round-trip bash failure stack `#HASH` hydrator:
 * seeds up to 2 distinct workspace files not already fresh in SnapshotStore,
 * returning ±3L numbered excerpts + `[path#HASH]` matching codeweave-pi's SnapshotStore digest.
 */
export function hydrateBashFailureStackContext(
  output: string,
  cwd: string,
  opts: {
    maxFiles?: number;
    radius?: number;
    freshTagsByPath?: Map<string, string>;
  } = {},
): BashFailureHydrationResult | undefined {
  if (typeof output !== "string" || !output.trim()) return undefined;
  let realCwd: string;
  try { realCwd = realpathSync(resolve(cwd)); } catch { return undefined; }
  const candidates = extractBashFailureLocations(output);
  if (candidates.length === 0) return undefined;

  const maxFiles = Math.max(1, opts.maxFiles ?? BASH_FAILURE_HYDRATE_MAX_FILES);
  const radius = Math.max(1, opts.radius ?? BASH_FAILURE_HYDRATE_RADIUS);
  const authorityBridge = (globalThis as any)[SNAPSHOT_AUTHORITY_BRIDGE_KEY];
  const seenCanonical = new Set<string>();
  const seenRecords: BashFailureHydrationResult["seen"] = [];
  const failureContext: BashFailureHydrationResult["failureContext"] = [];
  const blocks: string[] = [];

  for (const cand of candidates) {
    if (failureContext.length >= maxFiles) break;
    const rawPath = cand.rawPath.replace(/^[(\['"]+/, "").replace(/[)\]'"]+$/, "");
    if (!rawPath || isHiddenOrSecretFailurePath(rawPath)) continue;
    const resolvedPath = isAbsolute(rawPath) ? resolve(rawPath) : resolve(realCwd, rawPath);
    if (!existsSync(resolvedPath)) continue;
    let realFile: string;
    try { realFile = realpathSync(resolvedPath); } catch { continue; }
    if (realFile === realCwd || !realFile.startsWith(realCwd + sep)) continue;
    const relPath = relative(realCwd, realFile).split(sep).join("/");
    if (!relPath || isHiddenOrSecretFailurePath(relPath)) continue;
    if (seenCanonical.has(realFile)) continue;

    let st;
    try { st = statSync(realFile); } catch { continue; }
    if (!st.isFile() || st.size <= 0 || st.size > BASH_FAILURE_HYDRATE_MAX_FILE_BYTES) continue;
    let buf: Buffer;
    try { buf = readFileSync(realFile); } catch { continue; }
    if (isBinaryFileBuffer(buf)) continue;

    const rawText = buf.toString("utf8");
    const normalizedLf = rawText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    const splitRaw = normalizedLf.endsWith("\n") ? normalizedLf.slice(0, -1).split("\n") : normalizedLf.split("\n");
    if (splitRaw.length === 0) continue;

    const digest = computeSnapshotDigest(rawText);
    const tag = digest.slice(0, 8);

    // Skip files already fresh in SnapshotStore or our session fresh-tag cache
    let alreadyFresh = opts.freshTagsByPath?.get(realFile) === tag || opts.freshTagsByPath?.get(realFile) === digest;
    if (!alreadyFresh && authorityBridge && typeof authorityBridge === "object") {
      try {
        if (typeof authorityBridge.isFresh === "function" && authorityBridge.isFresh(realFile, digest)) {
          alreadyFresh = true;
        } else if (typeof authorityBridge.hasFresh === "function" && authorityBridge.hasFresh(realFile, digest)) {
          alreadyFresh = true;
        } else if (typeof authorityBridge.getSnapshot === "function") {
          const snap = authorityBridge.getSnapshot(realFile);
          if (snap && (snap.digest === digest || snap.tag === tag)) alreadyFresh = true;
        }
      } catch {}
    }
    if (alreadyFresh) {
      seenCanonical.add(realFile);
      continue;
    }

    const targetLine = Math.max(1, Math.min(splitRaw.length, cand.line));
    const from = Math.max(1, targetLine - radius);
    const to = Math.min(splitRaw.length, targetLine + radius);
    const lineNumbers: number[] = [];
    const excerptRows: string[] = [];
    for (let n = from; n <= to; n++) {
      lineNumbers.push(n);
      excerptRows.push(`${n}:${splitRaw[n - 1] ?? ""}`);
    }

    let finalTag = tag;
    let finalDigest = digest;
    if (typeof authorityBridge?.recordSnapshotAuthority === "function") {
      try {
        const rec = authorityBridge.recordSnapshotAuthority(realFile, rawText, lineNumbers);
        if (rec && typeof rec.tag === "string" && rec.tag) finalTag = rec.tag;
        if (rec && typeof rec.digest === "string" && rec.digest) finalDigest = rec.digest;
      } catch {}
    }
    opts.freshTagsByPath?.set(realFile, finalTag);
    seenCanonical.add(realFile);
    const excerpt = excerptRows.join("\n");
    seenRecords.push({
      path: relPath,
      canonicalPath: realFile,
      tag: finalTag,
      digest: finalDigest,
      intervals: [{ start: from, end: to }],
    });
    failureContext.push({
      path: relPath,
      hash: finalTag,
      line: targetLine,
      excerpt,
    });
    blocks.push(`[${relPath}#${finalTag}]\n${excerpt}`);
  }

  if (failureContext.length === 0) return undefined;
  return {
    text: `[failure-context]\n${blocks.join("\n\n")}`,
    seen: seenRecords,
    failureContext,
  };
}

function markUsedPingOrPipe(target: unknown): void {
  if (!target || typeof target !== "object") return;
  try {
    Object.defineProperty(target, USED_PING_OR_PIPE_SYMBOL, {
      value: true,
      enumerable: false,
      configurable: true,
      writable: true,
    });
  } catch {
    try { (target as Record<PropertyKey, unknown>)[USED_PING_OR_PIPE_SYMBOL] = true; } catch {}
  }
}
const UI_RST = "\x1b[0m";
const UI_ANSI_RE = /\x1b(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\))/g;
const UI_ANSI_AT_RE = /\x1b(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\))/y;
const UI_COLORS = { bash: "\x1b[38;2;249;199;79m", jobs: "\x1b[38;2;255;107;107m" };
const UI_THEME_COLORS = { toolTitle: "\x1b[38;2;205;214;244m", accent: "\x1b[38;2;137;220;235m", success: "\x1b[38;2;166;227;161m", warning: "\x1b[38;2;249;226;175m", error: "\x1b[38;2;243;139;168m", muted: "\x1b[38;2;139;148;158m" };
const UI_BOLD = "\x1b[1m";
const UI_EXTENDED_LINES = JEITO_DENSITY_BUDGETS.extended;
const UI_TOOL_ICONS = { bash: "\uf120", jobs: "\uf085" };
function configuredNerdFont(env = process.env, home = homedir()): boolean {
  const override = String((env as any).PI_NAV_NERD_FONT ?? "").trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(override)) return true;
  if (["0", "false", "no", "off"].includes(override)) return false;
  const terminal = String((env as any).TERM_PROGRAM ?? "").toLowerCase();
  const candidates = terminal.includes("ghostty") ? [join(home, ".config", "ghostty", "config")]
    : (env as any).KITTY_WINDOW_ID ? [join((env as any).KITTY_CONFIG_DIRECTORY ?? join(home, ".config", "kitty"), "kitty.conf")]
    : terminal.includes("wezterm") ? [join(home, ".wezterm.lua"), join(home, ".config", "wezterm", "wezterm.lua")] : [];
  for (const path of candidates) { try { if (/nerd\s*font/i.test(readFileSync(path, "utf8"))) return true; } catch {} }
  return false;
}
const UI_NERD_FONT = configuredNerdFont();
const JEITO_DENSITY_KEY = Symbol.for("pi.agent.jeitoDensity.v1");
const JEITO_DENSITY_STATE: { level: number } = (globalThis as any)[JEITO_DENSITY_KEY] ??= { level: 1 };
export function currentDensity(): "ultra" | "condensed" | "normal" | "extended" { return (["ultra","condensed","normal","extended"] as const)[JEITO_DENSITY_STATE.level] ?? "condensed"; }
export function cycleDensity(): "ultra" | "condensed" | "normal" | "extended" { JEITO_DENSITY_STATE.level = (JEITO_DENSITY_STATE.level + 1) % 4; return currentDensity(); }
export function resetUiDensityForTests() { JEITO_DENSITY_STATE.level = 0; }
function rememberDensity() {}
// Kept package-local for standalone installation; the fleet lifecycle tests cover this contract.
abstract class CachedBlock {
  private frame: { width: number; density: string; childRevision: number; lines: string[] } | undefined;
  revision = 0;
  protected childRevision(): number { return 0; }
  invalidate(): void { this.frame = undefined; this.revision++; }
  render(width: number): string[] {
    const density = currentDensity(), childRevision = this.childRevision();
    if (this.frame && this.frame.width === width && this.frame.density === density && this.frame.childRevision === childRevision) return this.frame.lines;
    const lines = this.renderLines(width);
    this.frame = { width, density, childRevision, lines };
    return lines;
  }
  protected abstract renderLines(width: number): string[];
}
class TextBlock extends CachedBlock {
  constructor(text = "", maxLines = UI_MAX_LINES) { super(); this.text = text; this.maxLines = maxLines; }
  setText(text) { if (text !== this.text) { this.text = text; this.invalidate(); } }
  wantsLeadingSpacer() { return currentDensity() !== "ultra"; }
  protected renderLines(width) { return capUi(this.text.split("\n").map(line => clampUi(line, width)), width, this.maxLines); }
}
function normalizeUiWidth(width, fallback = 100) { return Number.isFinite(width) && width > 0 ? Math.floor(width) : fallback; }
function stripUiAnsi(text) { return String(text ?? "").replace(UI_ANSI_RE, ""); }
function normalizeUiControls(text) {
  let out = "";
  for (let index = 0, input = String(text ?? ""); index < input.length;) {
    UI_ANSI_AT_RE.lastIndex = index;
    const ansi = UI_ANSI_AT_RE.exec(input);
    if (ansi) { out += ansi[0]; index = UI_ANSI_AT_RE.lastIndex; continue; }
    const code = input.codePointAt(index) ?? 0, char = String.fromCodePoint(code);
    index += char.length;
    if (char === "\t") { out += "   "; continue; }
    if (code < 32 || (code >= 0x7f && code < 0xa0)) { out += " "; continue; }
    out += char;
  }
  return out;
}
function uiWidth(text) { return visibleWidth(normalizeUiControls(text)); }
function clampUi(text, width = 100) { const w = normalizeUiWidth(width); const safe = normalizeUiControls(text); return visibleWidth(safe) <= w ? safe : truncateToWidth(safe, w, "…"); }
function capUi(lines, width, maxLines = UI_MAX_LINES, rail = "│", theme = undefined) { if (lines.length <= maxLines) return lines; const bottom = lines[lines.length - 1] || ""; const hasBottom = stripUiAnsi(bottom).startsWith("╰"); const head = hasBottom ? lines.slice(0, -1) : lines; const rows = head.map((text, index) => ({ id: `c${index}`, order: index, priority: 0, text })); const selection = selectCardRows(rows, Math.max(0, maxLines - 1)); const visible = selection.visible.map(row => row.text); if (selection.hiddenCount === 0) return hasBottom ? [...visible, bottom] : visible; const indicator = `… UI ${maxLines}-line cap`; if (hasBottom) { const room = Math.max(1, normalizeUiWidth(width) - 6); const available = room - uiWidth(indicator); const clipped = available >= 8 ? clampUi(bottom, available) : clampUi(bottom, room); return [...visible, uiWidth(clipped) + uiWidth(indicator) <= room ? `${clipped}${themeFg(theme, "muted", indicator)}` : clipped]; } const room = Math.max(1, normalizeUiWidth(width) - 5); return [...visible, `${rail} ${themeFg(theme, "muted", indicator)}`].map(line => clampUi(line, room)); }
// Footer-only UI omission at exact density budgets: reserve the indicator
// width first, then allocate the label head-first into what remains. Status
// glyphs, outcome wording and leading diagnostics survive; only optional tail
// metadata clips, and the disclosure never disappears. No label parsing.
function footerOmission(base, selection, rows, density, total, header, theme, width) {
  if (!selection || selection.hiddenCount === 0) return base;
  const extended = density === "extended";
  const nextTotal = density === "condensed" ? UI_MAX_LINES : UI_EXTENDED_LINES;
  const reveals = !extended && nextDensityReveals(rows, selection, nextTotal - header - 1);
  const tiers = footerOmissionTiers(density, total, reveals);
  const { head, suffix } = fitOmissionFooter(base, tiers, Math.max(1, normalizeUiWidth(width) - 6), uiWidth, clampUi);
  return head + themeFg(theme, "muted", suffix);
}
function uiColor(tool, text) { return `${UI_COLORS[tool] || UI_COLORS.bash}${text}${UI_RST}`; }
function themeFg(theme, style, text) { if (theme?.fg) return theme.fg(style, text); const color = UI_THEME_COLORS[style]; return color ? `${color}${text}${UI_RST}` : text; }
function themeBold(theme, text) { return theme?.bold ? theme.bold(text) : `${UI_BOLD}${text}${UI_RST}`; }
function colorStatusLabel(label, theme) { const m = /^([✗…✓◐⚠])(?:\s+)?(.*)$/.exec(String(label || "")); if (!m) return label; const style = m[1] === "✗" ? "error" : m[1] === "✓" ? "success" : "warning"; return `${themeFg(theme, style, m[1])}${m[2] ? ` ${m[2]}` : ""}`; }
function toolIcon(tool, theme) { const glyph = UI_NERD_FONT ? UI_TOOL_ICONS[tool] : ""; return glyph ? `${themeFg(theme, "accent", glyph)}  ` : ""; }
function toolTitle(tool, detail, theme) { return `${toolIcon(tool, theme)}${themeFg(theme, "toolTitle", themeBold(theme, tool))}${detail ? ` ${themeFg(theme, "accent", detail)}` : ""}`; }
function ultraTitleDetail(title, tool) {
  const plain = stripUiAnsi(title).replace(/\s+/g, " ").trim();
  const start = plain.indexOf(tool);
  return start < 0 ? "" : plain.slice(start + tool.length).trim();
}
function ultraMetric(label, tool) {
  let plain = stripUiAnsi(label).replace(/^[✓✗…◐⚠]\s*/u, "").trim();
  if (plain === tool) return "";
  if (plain.startsWith(`${tool} `)) plain = plain.slice(tool.length + 1).trim();
  return plain.replace(/^[\s·•—-]+/u, "");
}
function ultraHierarchyLine(head, target, metric, theme, width) {
  const available = Math.max(0, width - uiWidth(head));
  let targetBudget = target ? Math.max(0, available - 1) : 0;
  if (target && metric) {
    const metricReserve = Math.min(24, Math.max(8, Math.floor(available * 0.38)));
    targetBudget = Math.max(0, available - metricReserve - 4);
  }
  const targetText = targetBudget > 0 ? truncateToWidth(normalizeUiControls(target), targetBudget, "…") : "";
  const targetPart = targetText ? ` ${themeFg(theme, "accent", targetText)}` : "";
  const metricBudget = metric ? Math.max(0, width - uiWidth(head) - uiWidth(targetPart) - 3) : 0;
  const metricText = metricBudget > 0 ? truncateToWidth(normalizeUiControls(metric), metricBudget, "…") : "";
  const metricPart = metricText ? `${themeFg(theme, "muted", " · ")}${themeFg(theme, "muted", metricText)}` : "";
  return clampUi(`${head}${targetPart}${metricPart}`, width);
}
function frameTop(tool, title, width = 100) { const t = clampUi(title, Math.max(1, width - 6)); return `${uiColor(tool, "╭──")} ${t} ${uiColor(tool, "─".repeat(Math.max(1, width - uiWidth(t) - 5)))}`; }
function statusStyle(label) { const plain = stripUiAnsi(String(label || "")); return plain.startsWith("✗") ? "error" : plain.startsWith("✓") ? "success" : "warning"; }
function statusBorder(label, theme, text) { return themeFg(theme, statusStyle(label), text); }
function statusFrameTop(title, label, theme, width = 100) { const t = clampUi(title, Math.max(1, width - 6)); return `${statusBorder(label, theme, "╭──")} ${t} ${statusBorder(label, theme, "─".repeat(Math.max(1, width - uiWidth(t) - 5)))}`; }
function frameBottom(label, theme, width = 100) { const t = clampUi(label, Math.max(1, width - 6)); return `${statusBorder(label, theme, "╰──")} ${t} ${statusBorder(label, theme, "─".repeat(Math.max(1, width - uiWidth(t) - 5)))}`; }
/** Command controls are source text, not terminal instructions. A numbered
 * row is a script newline; ↳ marks width-only continuation of that same row. */
function commandRows(command: string, width: number, theme: any, note?: string): JeitoCardRow[] {
  const source = command.split("\n"), digits = String(source.length).length;
  const room = Math.max(1, width - 2 - digits - 3);
  const heading = note ? normalizeUiControls(stripUiAnsi(note)) : `${source.length} ${source.length === 1 ? "line" : "lines"}`;
  const rows: JeitoCardRow[] = [{ id: "command", group: "command", heading: true, order: 0, priority: 0, text: themeFg(theme, "muted", `Command · ${heading}`) }];
  source.forEach((line, index) => {
    const safe = line.replace(/[\x00-\x1f\x7f-\x9f]/g, char => char === "\t" ? "\\t" : `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`);
    for (const [part, text] of wrapTextWithAnsi(safe, room).entries()) {
      const gutter = `${String(part ? "↳" : index + 1).padStart(digits)} │ `;
      rows.push({ id: `command:${index}:${part}`, group: "command", order: rows.length, priority: rows.length === 1 ? 0 : 2, text: themeFg(theme, "muted", gutter) + themeFg(theme, "accent", text) });
    }
  });
  return rows;
}
class ShellDensityBlock extends CachedBlock {
  body: string; label: string; theme: any; width: number; tool: string; command?: string; commandNote?: string; embedded = false;
  constructor(body, label, theme, width, tool) { super(); this.body = body; this.label = label; this.theme = theme; this.width = width; this.tool = tool; }
  setText(text) { if (text !== this.body) { this.body = text; this.invalidate(); } }
  wantsLeadingSpacer() { return currentDensity() !== "ultra"; }
  private layoutRows(width: number): JeitoCardRow[] {
    const rows = this.command ? commandRows(this.command, width, this.theme, this.commandNote) : [];
    if (!this.body) return rows;
    const output = splitPhysicalLines(this.body).flatMap(line => wrapTextWithAnsi(normalizeUiControls(line), Math.max(1, width - 2)));
    if (this.command) rows.push({ id: "output", group: "output", heading: true, order: rows.length, priority: 1, text: themeFg(this.theme, "muted", "Output") });
    let usefulOutput = 0;
    for (const [index, text] of output.entries()) {
      // Keep useful output visible beside the command. Remaining command
      // source precedes the rest of the log, without discarding either.
      const useful = stripUiAnsi(text).trim().length > 0;
      const leadOutput = useful && usefulOutput++ < 2;
      const priority = !this.command ? 0 : leadOutput ? 1 : 3;
      rows.push({ id: `output:${index}`, group: this.command ? "output" : undefined, order: rows.length, priority, text });
    }
    return rows;
  }
  protected renderLines(width) {
    const w = normalizeUiWidth(width ?? this.width, 100);
    const density = currentDensity();
    if (density === "ultra") return [frameBottom(this.label, this.theme, w)];
    const total = density === "condensed" ? UI_CONDENSED_LINES : density === "extended" ? UI_EXTENDED_LINES : UI_MAX_LINES;
    // A card mounted under an existing call header shares that header's density
    // budget; a standalone card renders its own header inside the budget.
    const header = this.embedded ? 1 : 0;
    const rows = this.layoutRows(w);
    const selection = selectCardRows(rows, Math.max(0, total - header - 1));
    const rail = statusBorder(this.label, this.theme, "│");
    const bodyLines = selection.visible.map(row => `${rail} ${clampUi(row.text, Math.max(1, w - 2))}`);
    const label = footerOmission(this.label, selection, rows, density, total, header, this.theme, w);
    return [...bodyLines, frameBottom(label, this.theme, w)].map(line => clampUi(line, w));
  }
}
let activeShellCard: ShellUnifiedBlock | undefined;
function bindShellResultCard(ctx: any) { activeShellCard = ctx?.state?.card instanceof ShellUnifiedBlock ? ctx.state.card : undefined; }
function ensureShellCard(ctx: any, tool: string, theme: any, width: number, title: string, command?: string): ShellUnifiedBlock | undefined {
  const state = ctx?.state;
  if (!state || typeof state !== "object") return undefined;
  if (!(state as any).card || !((state as any).card instanceof ShellUnifiedBlock)) {
    (state as any).card = new ShellUnifiedBlock(width, title, tool, theme, command);
  } else {
    (state as any).card.refreshCall(title, width, theme, command);
  }
  return (state as any).card as ShellUnifiedBlock;
}
class ShellUnifiedBlock extends CachedBlock {
  tool: string; theme: any; width: number; title: string; command?: string; block: ShellDensityBlock | undefined;
  constructor(width: number, title: string, tool: string, theme: any, command?: string) { super(); this.width = width; this.title = title; this.tool = tool; this.theme = theme; this.command = command; }
  refreshCall(title: string, width: number, theme: any, command?: string) { this.invalidate(); this.title = title; this.width = width; this.theme = theme || this.theme; this.command = command; if (this.block) this.block.command = command; }
  wantsLeadingSpacer() { return currentDensity() !== "ultra"; }
  receiveBlock(block: ShellDensityBlock) { this.block = block; block.command = this.command; this.invalidate(); }
  setText(text: string) {
    // Generic text replacement is not a new command argument. Do not leave
    // the previous source attached; refreshCall owns source-aware updates.
    this.title = text;
    this.command = undefined;
    if (this.block) this.block.command = undefined;
    this.invalidate();
  }
  protected childRevision(): number { return this.block?.revision ?? 0; }
  invalidate(): void { super.invalidate(); this.block?.invalidate(); }
  protected renderLines(width) {
    const w = normalizeUiWidth(width ?? this.width, 100), density = currentDensity(), block = this.block;
    const titleDetail = ultraTitleDetail(this.title, this.tool);
    const ultraTarget = this.command ? [this.command.split("\n")[0], titleDetail].filter(Boolean).join(" · ") : this.tool === "jobs" ? titleDetail.split(/\s+/, 1)[0] : titleDetail;
    const ultraTool = themeFg(this.theme, "toolTitle", themeBold(this.theme, this.tool));
    if (!block) {
      if (density === "ultra") {
        const head = `${themeFg(this.theme, "warning", "…")} ${ultraTool}`;
        return [ultraHierarchyLine(head, ultraTarget, "", this.theme, w)];
      }
      const rawLabel = `… pending ${this.tool}`;
      const label = colorStatusLabel(rawLabel, this.theme);
      const pending = new ShellDensityBlock("", label, this.theme, w, this.tool);
      pending.embedded = true; pending.command = this.command;
      return [statusFrameTop(this.title, rawLabel, this.theme, w), ...pending.render(w)];
    }
    if (density === "ultra") {
      const plain = stripUiAnsi(block.label);
      const glyph = plain.match(/^[✓✗…◐⚠]/)?.[0] || "✓";
      const style = glyph === "✗" ? "error" : glyph === "✓" ? "success" : "warning";
      let plainLabel = ultraMetric(block.label, this.tool);
      if (ultraTarget && plainLabel.startsWith(ultraTarget)) plainLabel = plainLabel.slice(ultraTarget.length).replace(/^[\s·•—-]+/u, "").trim();
      const head = `${themeFg(this.theme, style, glyph)} ${ultraTool}`;
      return [ultraHierarchyLine(head, ultraTarget, plainLabel, this.theme, w)];
    }
    const top = statusFrameTop(this.title, block.label, this.theme, w);
    const body = block.render(w);
    const max = density === "condensed" ? UI_CONDENSED_LINES : density === "extended" ? UI_EXTENDED_LINES : UI_MAX_LINES;
    return capUi([top, ...(Array.isArray(body) ? body : [])].join("\n").split("\n").map(line => clampUi(line, w)), w, max, statusBorder(block.label, this.theme, "│"), this.theme);
  }
}
function frame(tool, body, label, theme, width = 100, commandNote?: string) { const previous = activeShellCard; activeShellCard = undefined; const block = new ShellDensityBlock(body, label, theme, width, tool); block.commandNote = commandNote; if (previous) { block.embedded = true; previous.receiveBlock(block); return { render: () => [], invalidate() {}, wantsLeadingSpacer() { return previous.wantsLeadingSpacer(); } }; } return block; }
function textOf(result) { return result?.content?.filter(x => x?.type === "text").map(x => x?.text ?? "").join("\n") ?? ""; }
function widthOf(opt, ctx) { return typeof ctx?.width === "number" && ctx.width > 0 ? ctx.width : typeof opt?.width === "number" && opt.width > 0 ? opt.width : 100; }
function icon(status) { return status === "error" ? "✗" : status === "running" || status === "pending" ? "…" : "✓"; }
function firstNonEmpty(text, fallback) { return String(text || "").split("\n").find(line => line.trim()) || fallback; }
function splitBody(text) { return text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n"); }
function countOutputLines(text) { const value = String(text ?? "").replace(/\r\n?/g, "\n").replace(/\n$/, ""); return !value || value === "(no output)" || value === "(no output yet)" ? 0 : value.split("\n").length; }
function bashOutputLineCount(text) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  let marker = -1;
  for (let index = 0; index < lines.length; index++) if (/^[^|\n]+\s+\|\s*/.test(lines[index])) marker = index;
  if (marker < 0) return countOutputLines(text);
  const first = lines[marker].replace(/^[^|\n]+\s+\|\s*/, "").replace(/^EXIT\s+\d+\s*/, "");
  return countOutputLines((first ? [first, ...lines.slice(marker + 1)] : lines.slice(marker + 1)).join("\n"));
}
function jobsOutputLineCount(text) { const value = String(text ?? ""); const split = value.indexOf("\n\n"); return split >= 0 ? countOutputLines(value.slice(split + 2)) : 0; }
function outputCountLabel(count) { return `${count} output ${count === 1 ? "line" : "lines"}`; }
function bashDetail(p: any = {}) { const actions = Array.isArray(p.action) ? p.action : []; const raw = p.raw ? " · raw" : ""; if (actions.includes("list")) return p.id ? `list ${p.id}` : "list saved cells"; if (p.command) { const lines = String(p.command).trim().split("\n"); return `${lines.length > 1 ? `${lines.length}-line script` : ""}${raw}`.trim(); } const verb = actions.includes("show") ? "show" : actions.includes("run") ? "run" : actions.includes("clone") ? "clone" : "script"; return `${verb} ${p.id || ""}${raw}`.trim(); }
function jobsDetail(p: any = {}) {
  if (Array.isArray(p.ids) && p.ids.length > 0) {
    return `${p.ids.join(",")}${p.mode ? ` ${p.mode}` : ""}${p.wait ? ` wait ${p.wait}s` : ""}${p.untilMatch ? ` until ${p.untilMatch}` : ""}`;
  }
  return p.id ? `${p.id}${p.wait ? ` wait ${p.wait}s` : ""}${p.delta ? " delta" : ""}${p.untilMatch ? ` until ${p.untilMatch}` : ""}${p.filter ? ` filter ${p.filter}` : ""}${p.signal ? ` ${p.signal}` : ""}` : "active jobs";
}
function bashLabel(text: string, result: any): string {
  const d = result?.details;
  const outputLines = Number.isInteger(d?.outputLines) ? d.outputLines : bashOutputLineCount(text);
  const count = outputCountLabel(outputLines);
  const id = d?.bodyId || "bash";
  if (d?.retainedDescendants) return `… ${d?.jobId || id} parent exited • descendants retained`;
  if (d?.cancelled) return `✗ ${id} cancelled • ${count}`;
  if (d?.captureComplete === false) return `✗ ${id} capture incomplete • ${count}`;
  if (Number.isInteger(d?.exitCode)) {
    const failed = result?.isError || d.exitCode !== 0;
    return `${failed ? "✗" : "✓"} ${id} exit ${d.exitCode}${result?.isError && d.exitCode === 0 ? " · result error" : ""} • ${count}`;
  }
  if (result?.isError) return `✗ ${id} exit ${d?.exitCode || 1} • ${count}`;
  const running = /(sh-[\w.-]+|bash) → (job-\d+) running/.exec(text);
  if (d?.backgrounded === true) return running ? `… ${running[1]} → ${running[2]} timed out • ${count}` : "… timed out";
  if (d?.jobId && d?.exitCode === undefined) return running ? `… ${running[1]} → ${running[2]} background` : "… background";
  const exited = /^([^\n|]+) \| EXIT (\d+)/m.exec(text);
  if (exited) return `✗ ${exited[1].trim()} exit ${exited[2]} • ${count}`;
  if (running) return `… ${running[1]} → ${running[2]} running`;
  if (/\bcreated \(/.test(text)) return "✓ created";
  if (/\bcloned from\b/.test(text)) return "✓ cloned";
  if (/^No saved bash scripts|\[completed\]|\[failed\]|\d+ lines?/m.test(text) && !/\|/.test(text)) return "✓ saved cells";
  const run = /^([^\n|]+) \|/m.exec(text);
  return run ? `✓ ${run[1].trim()} exit 0 • ${count}` : `✓ bash • ${count}`;
}
function jobsLabel(text) {
  const raw = String(text ?? "");
  const barrier = /^jobs barrier \[mode=(all|any) · trigger=([a-z]+) · (\d+)\/(\d+) settled\]/.exec(raw);
  if (barrier) {
    const failed = /^(?:-\s+)?job-\d+\s+\[failed(?:\]|\s*·)/m.test(raw);
    const settledAll = barrier[3] === barrier[4];
    const glyph = failed ? "✗" : settledAll || barrier[2] === "match" || barrier[2] === "any" ? "✓" : "…";
    return `${glyph} barrier ${barrier[3]}/${barrier[4]} (${barrier[2]})`;
  }
  const retained = /(job-\d+) \[(?:completed|failed|stopped)\][\s\S]*descendant/.exec(text); if (retained) return `… ${retained[1]} descendants retained`; const m = /(job-\d+) \[(running|stopped|completed|failed)\]/.exec(text); if (m) { const reported = /• (\d+) output lines?/.exec(text.split("\n", 1)[0]), count = reported ? Number(reported[1]) : jobsOutputLineCount(text), suffix = m[2] === "completed" || m[2] === "failed" ? ` • ${outputCountLabel(count)}` : ""; return `${icon(m[2] === "failed" ? "error" : m[2] === "running" || m[2] === "stopped" ? "running" : "success")} ${m[1]} ${m[2]}${suffix}`; } if (/No active jobs/.test(text)) return "✓ no active jobs"; if (/sent SIG/.test(text)) return "✓ signal sent"; return "✓ jobs";
}
function renderJobsBody(text, theme) {
  const value = String(text ?? "");
  if (/^No active jobs\.?$/.test(value.trim())) return [];
  const split = value.indexOf("\n\n");
  const header = split < 0 ? value : value.slice(0, split);
  const output = split < 0 ? "" : value.slice(split + 2);
  const match = /^(job-\d+) \[(running|stopped|completed|failed)\] (.*?) — ([^—•\n]+?)(?: — ([^•\n]+?))?(?: • (\d+) output lines?)?$/.exec(header.trim());
  if (!match) return value.split("\n").filter(Boolean).map(line => tintOutputLine(line, theme));
  const summary = [match[4].trim(), match[3].trim(), match[6] ? outputCountLabel(Number(match[6])) : "", match[5]?.trim() || ""].filter(Boolean).join(" · ");
  const outputLines = output.trim() && output.trim() !== "(no output)" ? splitBody(output) : [];
  return [themeFg(theme, "muted", summary), ...outputLines.map(line => tintOutputLine(line, theme))];
}
// Parse the flat execute() text into structured sections for hierarchical rendering.
// The model-facing text contract is unchanged; this is a UI-only projection.
function parseBashSections(text: string, exitCode?: number) {
  const raw = String(text ?? "");
  const sections = { cellHeader: "", scriptPreview: [] as string[], output: "", running: "" };
  // Backgrounded: "sh-1 → job-3 running\n\n<partial>"
  let m = /^(bash|sh-[\w.-]+) → (job-\d+) running(?:\n\n([\s\S]*))?$/.exec(raw);
  if (m) { sections.running = `${m[1]} → ${m[2]} running`; sections.output = m[3] || ""; return sections; }
  // Split cell-overview prefix (created/cloned/show) from the run output.
  // Consume one producer delimiter space, never stdout indentation/newlines.
  // Recorded success distinguishes literal stdout "EXIT N" from a failure header.
  const lines = raw.split("\n");
  let splitAt = -1;
  for (let i = 0; i < lines.length; i++) if (/^(bash|sh-[\w.-]+)\s+\|\s*(EXIT\s+\d+\s*)?/.test(lines[i])) { splitAt = i; break; }
  if (splitAt > 0) {
    const prefix = lines.slice(0, splitAt).join("\n");
    const runLine = lines[splitAt];
    const body = lines.slice(splitAt + 1).join("\n");
    // First prefix line is the summary (e.g. "sh-1 created (5 lines) — subtitle"); following "n| ..." lines are the script preview.
    const prefixLines = prefix.split("\n");
    sections.cellHeader = prefixLines[0] || "";
    sections.scriptPreview = prefixLines.slice(1).filter(l => /^\d+\|\s/.test(l) || l === "...");
    const exitm = exitCode === 0 ? null : /^\S+\s+\| ?EXIT\s+(\d+)\s*$/.exec(runLine);
    sections.output = exitm ? body : `${runLine.replace(/^\S+\s+\| ?/, "")}\n${body}`.replace(/\n$/, "");
    return sections;
  }
  // Bare run with no prefix: "bash | <out>" or pure output.
  m = /^([^\n|]+)\s+\| ?([\s\S]*)$/.exec(raw);
  if (m && !raw.includes("\n\n") || /^(bash|sh-[\w.-]+)\s+\|/.test(raw)) {
    const exitm = exitCode === 0 ? null : /^\S+\s+\| ?EXIT\s+(\d+)\s*$/.exec(raw.split("\n")[0]);
    if (exitm) { sections.output = raw.split("\n").slice(1).join("\n").replace(/\n$/, ""); return sections; }
    sections.output = raw.replace(/^[^\n|]+\s+\| ?/, "").replace(/\n$/, "");
    return sections;
  }
  // List / show / pure text: no transformation.
  sections.output = raw;
  return sections;
}
function tintOutputLine(line, theme) {
  // Keep command output mostly plain (per DESIGN.md), but tint lines that look like
  // errors/warnings so failures are scannable. Keeps failures scannable in command output.
  const s = String(line ?? "");
  if (!s.trim()) return s;
  if (/\b(error|fail|fatal|panic|segfault|exception|traceback)/i.test(s)) return themeFg(theme, "error", s);
  if (/^\s*(warning|warn)\b/i.test(s)) return themeFg(theme, "warning", s);
  return s;
}
function renderBashBody(text, theme, includeScript = true, exitCode?: number) {
  const sections = parseBashSections(text, exitCode);
  const out = [];
  const dim = s => themeFg(theme, "toolTitle", s);
  if (sections.running) {
    if (includeScript) out.push(dim(`${sections.running}`));
    if (sections.output && sections.output !== "(no output yet)") out.push(...sections.output.split("\n").map(l => tintOutputLine(l, theme)));
    if (!out.length) out.push("(no output yet)");
    return out;
  }
  if (sections.cellHeader && includeScript) {
    // "sh-1 created (5 lines) — subtitle" → "sh-1 created · 5 lines · subtitle"
    const h = sections.cellHeader
      .replace(/^(\S+)\s+(created|cloned from \S+|patched from \S+|saved|show)\s+\((\d+)\s+lines?\)(?:\s+—\s+(.*))?$/, (_, id, verb, n, sub) => {
        const parts = [`${id} ${verb}`, `${n} lines`];
        if (sub) parts.push(sub);
        return parts.join(" · ");
      });
    out.push(dim(h === sections.cellHeader ? sections.cellHeader : h));
    for (const previewLine of sections.scriptPreview) out.push(themeFg(theme, "toolTitle", previewLine.replace(/^(\d+)\|/, "$1 │")));
  }
  if (sections.output) {
    if (out.length) out.push(themeFg(theme, "toolTitle", "─".repeat(2)));
    out.push(...sections.output.split("\n").map(l => tintOutputLine(l, theme)));
  } else if (!out.length) {
    out.push("(no output)");
  }
  return out;
}
function renderBashCall(args: any, theme: any, ctx: any = {}) {
  const title = toolTitle("bash", bashDetail(args), theme);
  const w = widthOf(undefined, ctx);
  const command = typeof args?.command === "string" ? args.command.trim() : undefined;
  return ensureShellCard(ctx, "bash", theme, w, title, command) ?? new ShellUnifiedBlock(w, title, "bash", theme, command);
}
function renderBashResult(result: any, opt: any, theme: any, ctx: any = {}) {
  bindShellResultCard(ctx);
  const text = textOf(result), hasCommand = !!ctx?.state?.card?.command;
  const sections = hasCommand ? parseBashSections(text, result?.details?.exitCode) : undefined;
  const note = sections?.cellHeader || sections?.running;
  return frame("bash", renderBashBody(text, theme, !hasCommand, result?.details?.exitCode).join("\n") || "(no output)",
    colorStatusLabel(bashLabel(text, { ...result, isError: ctx.isError ?? result?.isError }), theme),
    theme, widthOf(opt, ctx), note);
}
function renderJobsCall(args, theme, ctx = {}) {
  const title = toolTitle("jobs", jobsDetail(args), theme);
  const w = widthOf(undefined, ctx);
  const card = ensureShellCard(ctx, "jobs", theme, w, title);
  if (card) return card as any;
  return new TextBlock(frameTop("jobs", title, w));
}
function renderJobsResult(result, opt, theme, ctx = {}) { bindShellResultCard(ctx); const text = textOf(result); const label = (ctx.isError ?? result?.isError) && !/\[failed(?:\]|\s*·)/.test(text) ? "✗ jobs failed" : jobsLabel(text); const body = renderJobsBody(text, theme).join("\n"); return frame("jobs", body, colorStatusLabel(label, theme), theme, widthOf(opt, ctx)); }
function completionPreviewRows(data, theme) {
  const raw = String(data.preview || "").trim();
  if (!raw || raw === "(no output)") return [];
  return splitPhysicalLines(raw).map(line => tintOutputLine(line, theme));
}
class JobDoneBlock extends CachedBlock {
  constructor(data, _expanded, theme) { super(); this.data = data; this.theme = theme; }
  wantsLeadingSpacer() { return currentDensity() !== "ultra"; }
  protected renderLines(width) {
    const w = normalizeUiWidth(width, 100), density = currentDensity(), d = this.data;
    const failed = d.status === "failed" || (Number.isInteger(d.exitCode) && d.exitCode !== 0);
    const style = failed ? "error" : d.retainedDescendants ? "warning" : "success", glyph = failed ? "✗" : d.retainedDescendants ? "…" : "✓", state = d.retainedDescendants ? "parent exited; descendants retained" : failed ? "failed" : "completed";
    const tool = themeFg(this.theme, "toolTitle", themeBold(this.theme, "jobs"));
    const target = String(d.jobId || "job");
    const outputLines = Number.isInteger(d.outputLines) ? d.outputLines : countOutputLines(String(d.preview || ""));
    const outputMode = d.kind === "codemode" ? "native" : d.compressed ? "LeanCTX" : "raw";
    const metrics = [state, failed && Number.isInteger(d.exitCode) ? `exit ${d.exitCode}` : "", d.elapsed, outputCountLabel(outputLines), outputMode].filter(Boolean).join(" · ");
    if (density === "ultra") return [ultraHierarchyLine(`${themeFg(this.theme, style, glyph)} ${tool}`, target, metrics, this.theme, w)];

    const max = density === "condensed" ? UI_CONDENSED_LINES : density === "extended" ? UI_EXTENDED_LINES : UI_MAX_LINES;
    const summary = themeFg(this.theme, "muted", [d.kind === "codemode" ? "codemode" : d.bodyId, d.elapsed, outputCountLabel(outputLines), outputMode].filter(Boolean).join(" · "));
    const prefix = [summary];
    if (failed || d.retainedDescendants) prefix.push(themeFg(this.theme, "accent", `Inspect: jobs({ id: "${d.jobId}", delta: true })`));
    const previewRows = completionPreviewRows(d, this.theme).map((text, index) => ({ id: `p${index}`, order: index, priority: -index, text }));
    const previewSelection = selectCardRows(previewRows, Math.max(0, max - 2 - prefix.length));
    const body = [...prefix, ...previewSelection.visible.map(row => row.text)];
    const rawLabel = `${glyph} ${d.jobId} ${state}${failed && Number.isInteger(d.exitCode) ? ` · exit ${d.exitCode}` : ""}`;
    const rail = statusBorder(rawLabel, this.theme, "│");
    const title = toolTitle("jobs", d.jobId, this.theme);
    const label = footerOmission(colorStatusLabel(rawLabel, this.theme), previewSelection, previewRows, density, max, 0, this.theme, w);
    return [statusFrameTop(title, rawLabel, this.theme, w), ...body.map(line => `${rail} ${clampUi(line, Math.max(1, w - 2))}`), frameBottom(label, this.theme, w)].map(line => clampUi(line, w));
  }
}
function renderJobDoneEntry(entry, { expanded } = {}, theme) { return new JobDoneBlock(entry?.data, !!expanded, theme); }

export const __jeitoShellUi = { renderBashCall, renderBashResult, renderJobsCall, renderJobsResult, renderJobDoneEntry, resetUiDensityForTests, currentDensity, cycleDensity, countOutputLines, bashOutputLineCount, jobsOutputLineCount, readLogSlice };
export function resolvePiSettingsPath(env: NodeJS.ProcessEnv = process.env): string {
  const envDir = String(env.PI_CODING_AGENT_DIR ?? "").trim();
  const agentDir = envDir ? resolve(envDir) : join(homedir(), ".pi", "agent");
  return join(agentDir, "settings.json");
}
export function isCodemodeEnabledInSettings(env: NodeJS.ProcessEnv = process.env): boolean {
  const settingsPath = resolvePiSettingsPath(env);
  if (!existsSync(settingsPath)) return false;
  try {
    const parsed = JSON.parse(readFileSync(settingsPath, "utf8"));
    const mode = parsed?.codemode?.mode;
    return mode === "on" || mode === "only";
  } catch {
    return false;
  }
}
export default function(pi: any, options?: { sessionsDir?: string }) {
  const session = new ShellSession(pi, requireLeanCtxRuntime());
  const capabilityLedger = new CapabilityLedger();
  const codemodeRoots = new Map<string, string>();
  const retainedCodemodeRoots = new Set<string>();
  const toolCallMeta = new Map<string, { command?: string; cwd?: string; paths?: string[]; inputText?: string; rawInputObj?: Record<string, unknown>; agentName?: string; startedAt: number }>();
  const activeToolsCalls = new Map<string, { request?: string; agentName?: string; innerRecorded: Set<string> }>();
  let activeSessionKey: string | undefined;
  const activeV8Repls = new Map<string, V8ReplClient>();
  const preHibernateHooksKey = Symbol.for("pi.jeito.preHibernateHooks.v1");
  const disposeActiveV8Repls = async () => {
    if (activeV8Repls.size === 0) return;
    const toClose = [...activeV8Repls.values()];
    activeV8Repls.clear();
    await Promise.all(toClose.map((c) => c.dispose().catch(() => {})));
  };
  (() => {
    const g = globalThis as Record<symbol, unknown>;
    let hooks = g[preHibernateHooksKey] as Set<() => void | Promise<void>> | undefined;
    if (!(hooks instanceof Set)) {
      hooks = new Set();
      g[preHibernateHooksKey] = hooks;
    }
    hooks.add(disposeActiveV8Repls);
  })();
  let bashFrameSeq = 0;
  const sessionFreshTags = new Map<string, string>();
  const announcedSavedToolsCwds = new Set<string>();
  const recordSessionFreshFile = (rawPath: unknown, hashOrTag: unknown, baseCwd?: string) => {
    if (typeof rawPath !== "string" || !rawPath.trim()) return;
    if (typeof hashOrTag !== "string" || !/^[0-9A-Fa-f]{8,64}$/.test(hashOrTag)) return;
    const cleanPath = stripReadSelectorSuffix(rawPath.trim());
    if (!cleanPath) return;
    try {
      const abs = isAbsolute(cleanPath) ? resolve(cleanPath) : resolve(baseCwd ?? process.cwd(), cleanPath);
      const real = realpathSync(abs);
      sessionFreshTags.set(real, hashOrTag.toUpperCase());
    } catch {}
  };
  const getRegisteredTools = () => {
    try {
      if (typeof pi?.getAllTools === "function") return pi.getAllTools();
      if (typeof pi?.getActiveTools === "function") return pi.getActiveTools();
    } catch {}
    return undefined;
  };
  const frameStoreFor = (ctx?: any) => getFrameStore(ctx, undefined, undefined, { registeredTools: getRegisteredTools() });
  const getReplClient = (
    ctx?: any,
    replOpts?: { cwd?: string; readOnly?: boolean; allowedReadRoots?: string[] },
  ) => {
    const rawCwd = replOpts?.cwd ?? ctx?.cwd ?? process.cwd();
    let resolvedCwd = resolve(rawCwd);
    try { resolvedCwd = realpathSync(resolvedCwd); } catch {}
    const readOnly = typeof replOpts?.readOnly === "boolean"
      ? replOpts.readOnly
      : isRestrictedReadOnlyContext(ctx, typeof pi?.getActiveTools === "function" ? pi.getActiveTools() : undefined);
    const key = `${readOnly ? "ro" : "rw"}:${resolvedCwd}`;
    let client = activeV8Repls.get(key);
    if (!client) {
      const sharedStore = getSharedCodemodeStore(session, ctx);
      const fsStore = frameStoreFor(ctx);
      client = new V8ReplClient({
        cwd: resolvedCwd,
        sessionDir: sharedStore.dir,
        framesDbPath: fsStore?.dbPath,
        ...(readOnly ? { readOnly: true, allowedReadRoots: replOpts?.allowedReadRoots ?? [resolvedCwd] } : {}),
      });
      activeV8Repls.set(key, client);
    }
    return client;
  };
  registerUserLibDispatcher(() => getSharedLibStore());
  (globalThis as any)[Symbol.for("pi.jeito.stashRejectedDraft.v1")] = (
    toolName: string,
    argsObj: Record<string, unknown>,
    ctx?: any,
  ) => stashRejectedDraft(frameStoreFor(ctx), toolName, argsObj);
  (globalThis as any)[Symbol.for("pi.jeito.expandEditInput.v1")] = (
    editInput: string,
    ctx?: any,
    opts?: { cwd?: string },
  ) => expandEditPlusLines(editInput, frameStoreFor(ctx), {
    cwd: opts?.cwd ?? ctx?.cwd ?? process.cwd(),
    restricted: isRestrictedReadOnlyContext(ctx, typeof pi?.getActiveTools === "function" ? pi.getActiveTools() : undefined),
    lookupCellInput: (ns: "cm" | "sh", id: string) => {
      if (ns === "cm") return session.getCodemodeCell(id.startsWith("cm-") ? id : `cm-${id}`);
      const body = session.bodies.get(id.startsWith("sh-") ? id : `sh-${id}`);
      return typeof body?.body === "string" ? body.body : undefined;
    },
  });
  const releaseCodemodeRoot = (rootId: string) => {
    retainedCodemodeRoots.delete(rootId);
    for (const [id, root] of codemodeRoots) if (root === rootId) codemodeRoots.delete(id);
  };
  const sdk = piSdk as any;
  let registeredCodemodeTool: any;
  let codemodeCellStoreResolver: ((ctx?: any) => any) | undefined;
  let lastTextbookStackCwd: string | undefined;
  if (typeof sdk.createCodemodeExtension === "function") {
    try {
      const startupStack = setActiveWorkspaceStackContext(detectWorkspaceStackSync(process.cwd()));
      lastTextbookStackCwd = startupStack?.cwd;
      const native = captureNativeCodemode(pi, sdk.createCodemodeExtension());
      const adapted = createCodemodeAdapter(native, session, {
        retainRoot: id => { retainedCodemodeRoots.add(id); codemodeRoots.set(id, id); }, releaseRoot: releaseCodemodeRoot,
        capabilityLedger,
        getRegisteredTools,
        getActiveTools: () => (typeof pi?.getActiveTools === "function" ? pi.getActiveTools() : undefined),
        defaultInterpreter: "v8",
        getReplClient,
      });
      // Modern Pi admits native MCP calls through reachesTools, which the adapter
      // preserves. Older Pi needs the already-prepared native schema bridge.
      if (typeof native.reachesTools !== "function" && sdk.NATIVE_CODEMODE_SCHEMA_DECORATION_API_VERSION !== 1) throw new Error("This Pi predates native reachesTools support");
      installCodemodeRuntime(sdk);
      const adaptedTool = isCodemodeEnabledInSettings()
        ? { ...adapted, defaultActive: true }
        : adapted;
      registeredCodemodeTool = adaptedTool;
      codemodeCellStoreResolver = adapted?.[CODEMODE_CELL_STORE_RESOLVER_KEY];
      pi.registerTool(adaptedTool);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      pi.on("session_start", (_event: any, ctx: any) => ctx.ui?.notify?.(`Shell could not apply codemode continuation to this runtime: ${reason}. Native codemode remains unchanged.`, "error"));
    }
  }
  installScratchCellBridge({
    session,
    ...(codemodeCellStoreResolver ? { resolveCellStore: codemodeCellStoreResolver } : {}),
    ...(registeredCodemodeTool
      ? {
        runCodemodeCell: async (cellId: string, runOpts: { cwd?: string; ctx?: any; signal?: AbortSignal }) =>
          registeredCodemodeTool.execute(
            `edit_cell_${Date.now().toString(36)}`,
            { id: cellId, action: ["run"], ...(runOpts.cwd ? { cwd: runOpts.cwd } : {}) },
            runOpts.signal,
            undefined,
            runOpts.ctx,
          ),
      }
      : {}),
    runBashCell: async (cellId: string, runOpts: { cwd?: string; ctx?: any; signal?: AbortSignal }) =>
      session.executeBash(
        { id: cellId, action: ["run"], ...(runOpts.cwd ? { cwd: runOpts.cwd } : {}) },
        runOpts.signal,
        runOpts.ctx,
      ),
  });
  pi.on("before_agent_start", (event: any, ctx?: any) => {
    try {
      const rawPrompt = typeof event?.prompt === "string"
        ? event.prompt
        : (typeof event?.message?.content === "string"
          ? event.message.content
          : Array.isArray(event?.message?.content)
            ? event.message.content
              .filter((b: any) => b?.type === "text" && typeof b.text === "string")
              .map((b: any) => b.text)
              .join("\n")
            : "");
      if (rawPrompt && rawPrompt.trim()) {
        frameStoreFor(ctx).record({ kind: "prompt", trust: "user", payload: rawPrompt });
      }
      // Turn-1 self-advertising for saved project tools (`~/.pi/navigation/projects/<slug>-<hash>/tools/*.ts`)
      const cwd = typeof ctx?.cwd === "string" && ctx.cwd.trim() ? resolve(ctx.cwd) : undefined;
      if (cwd && !announcedSavedToolsCwds.has(cwd)) {
        announcedSavedToolsCwds.add(cwd);
        const savedHint = formatWorkspaceLibsHint(cwd, { savedToolsOnly: true });
        if (savedHint) {
          return {
            message: {
              customType: "jeito_ws_tools",
              content: `${savedHint} (call directly in codemode; zero setup required)`,
              display: false,
            },
          };
        }
      }
    } catch {}
  });
  const activeTopLevelCallsBySession = new Map<string, Set<string>>();
  const sessionTurnKey = (ctx?: any): string => {
    try {
      const sid = typeof ctx?.sessionManager?.getSessionId === "function" ? ctx.sessionManager.getSessionId() : undefined;
      if (typeof sid === "string" && sid.trim()) return sid.trim();
    } catch {}
    return activeSessionKey || "default";
  };
  pi.on("tool_call", async (event: { toolCallId: string; toolName: string; parentToolCallId?: string; input?: Record<string, any> }, ctx?: any) => {
    if (!event.parentToolCallId && event.toolCallId) {
      try {
        const sk = sessionTurnKey(ctx);
        let activeSet = activeTopLevelCallsBySession.get(sk);
        if (!activeSet) {
          activeSet = new Set();
          activeTopLevelCallsBySession.set(sk, activeSet);
        }
        if (activeSet.size === 0) {
          frameStoreFor(ctx).markTurnBoundary();
        }
        activeSet.add(event.toolCallId);
      } catch {}
    }
    const inherited = event.parentToolCallId ? codemodeRoots.get(event.parentToolCallId) : undefined;
    const root = inherited ?? (["codemode", "codemode-deferred"].includes(event.toolName) ? event.toolCallId : undefined);
    if (root) {
      codemodeRoots.set(event.toolCallId, root);
      if (inherited && event.toolName && event.toolName !== "__jeito_rt") {
        capabilityLedger.record(root, event.toolName);
      }
    } else codemodeRoots.delete(event.toolCallId);

    // Strict byte-0 `JEITO_ATTACH: prompt:last, sa:foo\n` single-hop expansion (never mid-body!)
    const input = event?.input;
    if (input && typeof input === "object") {
      const baseCwd = ctx?.cwd ?? process.cwd();
      const rawInputCwd = typeof input.cwd === "string" && input.cwd.trim() ? input.cwd.trim() : undefined;
      const pipeOpts = {
        cwd: rawInputCwd ? resolve(baseCwd, rawInputCwd) : baseCwd,
        restricted: isRestrictedReadOnlyContext(ctx, typeof pi?.getActiveTools === "function" ? pi.getActiveTools() : undefined),
        lookupCellInput: (ns: "cm" | "sh", id: string) => {
          if (ns === "cm") return session.getCodemodeCell(id.startsWith("cm-") ? id : `cm-${id}`);
          const body = session.bodies.get(id.startsWith("sh-") ? id : `sh-${id}`);
          return typeof body?.body === "string" ? body.body : undefined;
        },
      };
      let rawInputClone: Record<string, unknown> | undefined;
      let serializedInputText: string | undefined;
      try {
        serializedInputText = JSON.stringify(input);
        if (serializedInputText.length >= 1500) {
          rawInputClone = JSON.parse(serializedInputText);
        }
      } catch {}

      const expandGeneralStringFieldsInPlace = (
        targetObj: Record<string, any>,
        frames: ReturnType<typeof frameStoreFor>,
        skipKeys?: ReadonlySet<string>,
      ) => {
        const expanded = expandToolArgsTokens(targetObj, frames, pipeOpts, skipKeys);
        if (expanded.expanded && expanded.data && typeof expanded.data === "object" && !Array.isArray(expanded.data)) {
          for (const [k, v] of Object.entries(expanded.data as Record<string, unknown>)) {
            if (skipKeys?.has(k)) continue;
            targetObj[k] = v;
          }
          markUsedPingOrPipe(targetObj);
          markUsedPingOrPipe(input);
        }
      };

      const handleDelegationCarrier = async (
        targetTool: string,
        targetObj: Record<string, any>,
        callId: string,
      ): Promise<{ agentName?: string; handledField?: string }> => {
        let field: string | undefined;
        if (targetTool === "subagent") field = "task";
        else if (targetTool === "subagent_send" || targetTool === "subagent_resume") field = "message";
        else if (targetTool === "mcp__t3-code__delegate_task") field = typeof targetObj.prompt === "string" ? "prompt" : "task";
        else if (targetTool === "t3_thread_send" || targetTool === "mcp__t3-code__t3_thread_send") field = typeof targetObj.message === "string" ? "message" : "prompt";
        if (!field) return {};
        const agentName = String(targetObj.name ?? targetObj.agent ?? targetObj.title ?? targetObj.threadId ?? "").trim() || undefined;
        const frames = frameStoreFor(ctx);
        try { frames.registerAsActiveParent(ctx?.cwd); } catch {}
        // First-class typed `delivery?: "inline" | "ping"` and `attach?: string[]` on delegation tools
        const typedDelivery = typeof targetObj.delivery === "string" ? targetObj.delivery.trim().toLowerCase() : undefined;
        const typedAttach = Array.isArray(targetObj.attach)
          ? targetObj.attach.map((item: unknown) => String(item ?? "").trim()).filter(Boolean)
          : undefined;
        if ("delivery" in targetObj) delete targetObj.delivery;
        if ("attach" in targetObj) delete targetObj.attach;
        const typedZone = typeof targetObj.zone === "string" ? targetObj.zone.trim() : undefined;
        if ("zone" in targetObj) delete targetObj.zone;
        if (typedZone && agentName) {
          try {
            const kv = getSharedCodemodeStore(ctx);
            const zoneMap = (kv.get("__jeito_agent_zone_map_v1__") as Record<string, string> | undefined) ?? {};
            kv.set("__jeito_agent_zone_map_v1__", { ...zoneMap, [agentName]: typedZone });
          } catch {}
        }
        if (typedDelivery === "ping") {
          markUsedPingOrPipe(targetObj);
          markUsedPingOrPipe(input);
          savePingPolicy(frames, { callId, agentName });
        }
        if (typeof targetObj[field] === "string") {
          // Strip leading @ping / @quiet / JEITO_DELIVERY: ping BEFORE child execution
          const ping = stripPingDirective(targetObj[field]);
          if (ping.isPing) {
            targetObj[field] = ping.stripped;
            markUsedPingOrPipe(targetObj);
            markUsedPingOrPipe(input);
            savePingPolicy(frames, { callId, agentName });
          } else if (typedDelivery !== "ping" && agentName) {
            // Delete any stale ping:agent:<slug> policy so non-@ping turns are never silenced
            clearPingPolicy(frames, { agentName });
          }
          if (typedAttach && typedAttach.length > 0) {
            const fileTokens: string[] = [];
            const frameHandles: string[] = [];
            const intentPrefixes: string[] = [];
            for (const entry of typedAttach) {
              if (entry === "intent:current" || entry === "intent:spine") {
                const kv = getSharedCodemodeStore(ctx);
                const cap = extractSessionIntentSpine(ctx, 10, kv).capsule;
                if (cap) intentPrefixes.push(cap);
              } else if (/^file:/i.test(entry) || entry.startsWith("{{@")) {
                fileTokens.push(entry.startsWith("{{@") ? entry : `{{@${entry}}}`);
              } else {
                frameHandles.push(entry);
              }
            }
            const prefixes: string[] = [...intentPrefixes];
            if (frameHandles.length > 0) {
              try {
                const expanded = await expandByteZeroJeitoAttach(`JEITO_ATTACH: ${frameHandles.join(", ")}\n`, frames);
                if (expanded.expanded && expanded.text.trim()) {
                  prefixes.push(expanded.text.trimEnd());
                  markUsedPingOrPipe(targetObj);
                  markUsedPingOrPipe(input);
                }
              } catch {}
            }
            if (fileTokens.length > 0) {
              const expandedFiles = expandDelegationText(fileTokens.join("\n"), frames, pipeOpts);
              if (expandedFiles.expanded && expandedFiles.text.trim()) {
                prefixes.push(expandedFiles.text.trimEnd());
                markUsedPingOrPipe(targetObj);
                markUsedPingOrPipe(input);
              }
            }
            if (prefixes.length > 0) {
              targetObj[field] = `${prefixes.join("\n\n")}\n\n${targetObj[field]}`;
            }
          }
          // Expand {{@...}} strictly on caller-authored text BEFORE JEITO_ATTACH: splices untrusted frames!
          if (targetObj[field].includes("{{@") || targetObj[field].includes("\\{{@")) {
            const piped = expandDelegationText(targetObj[field], frames, pipeOpts);
            targetObj[field] = piped.text;
            if (piped.expanded) {
              markUsedPingOrPipe(targetObj);
              markUsedPingOrPipe(input);
            }
          }
          if (targetObj[field].startsWith("JEITO_ATTACH:")) {
            try {
              const expanded = await expandByteZeroJeitoAttach(targetObj[field], frames);
              if (expanded.expanded) targetObj[field] = expanded.text;
            } catch {}
          }
          // Automatic "Intent, Not Plan" inheritance for standalone subagents (unless fork:true, noIntent:true, or blind/goldfish/cold/breaker examiner):
          const isSpawnCall = targetTool === "subagent" || targetTool === "mcp__t3-code__delegate_task";
          const isResumeOrSendCall =
            targetTool === "subagent_resume"
            || targetTool === "subagent_send"
            || targetTool === "t3_thread_send"
            || targetTool === "mcp__t3-code__t3_thread_send";
          if (isResumeOrSendCall && !targetObj[field].includes("[External Workspace Delta Since Your Last Turn")) {
            try {
              const kv = getSharedCodemodeStore(ctx);
              const deltaText = buildResumeDeltaForSession(
                {
                  name: agentName,
                  sessionPath: typeof targetObj.sessionPath === "string" ? targetObj.sessionPath : undefined,
                  cwd: ctx?.cwd,
                },
                kv,
              );
              if (deltaText) {
                targetObj[field] = `${deltaText}\n\n${targetObj[field]}`;
              }
            } catch {}
          }
          const isBlindRole = /\b(?:blind|goldfish|cold|breaker)\b/i.test(`${agentName ?? ""} ${String(targetObj.agent ?? "")}`);
          if ("noIntent" in targetObj) {
            const skip = targetObj.noIntent === true;
            delete targetObj.noIntent;
            if (skip) return { agentName, handledField: field };
          }
          if (
            isSpawnCall
            && targetObj.fork !== true
            && !isBlindRole
            && !targetObj[field].includes("[Living Founder Intent —")
            && !targetObj[field].includes("=== VERBATIM HUMAN-INTENT SPINE")
          ) {
            try {
              const kv = getSharedCodemodeStore(ctx);
              const spine = extractSessionIntentSpine(ctx, 8, kv);
              if ((spine.totalHumanPrompts ?? spine.count) > 0 && spine.capsule) {
                const childThinking = String(targetObj.thinking ?? "").trim().toLowerCase();
                const isMechanicalLookup = childThinking === "low" || childThinking === "minimal" || childThinking === "off";
                const honestyContract = isMechanicalLookup
                  ? ""
                  : [
                      "",
                      "[Helper Honesty Contract — Do NOT silently prune bold options to look neat]",
                      "End your report with `### Honest Counter-Check` (3 concise bullets):",
                      "1. **Boldest high-ceiling bet & obstacle solved:** the deepest simplification/design you committed to and how you solved its hardest v0.1 obstacle (never bury a 20x design behind a fixable plumbing excuse; if an assigned fence forces pass-through coupling, surface that tension 1-on-1 before bulk generation).",
                      "2. **Proven promises vs. unproved coupling:** what you verified in real bytes/runtime vs. inherited assumptions still unproven.",
                      "3. **Break-case / discriminating observation:** the concrete condition or runtime observation that would flip this call.",
                    ].join("\n");
                targetObj[field] = `${spine.capsule}${honestyContract}\n\n${targetObj[field]}`;
              }
            } catch {}
          }
        }
        return { agentName, handledField: field };
      };

      if (event.toolName === "bash") {
        try {
          const frames = frameStoreFor(ctx);
          if (typeof input.stdin === "string" && (input.stdin.includes("{{@") || input.stdin.includes("\\{{@"))) {
            const stdinRes = expandBashStdin(input.stdin, frames, pipeOpts);
            input.stdin = stdinRes.text;
            if (stdinRes.expanded) markUsedPingOrPipe(input);
          }
          if (typeof input.command === "string" && (input.command.includes("{{@") || input.command.includes("\\{{@"))) {
            const cmdRes = expandBashCommandTokens(input.command, frames, pipeOpts);
            input.command = cmdRes.command;
            if (cmdRes.expanded) markUsedPingOrPipe(input);
          }
        } catch (err) {
          return { block: true, reason: err instanceof Error ? err.message : String(err) };
        }
        let cmd = typeof input.command === "string" ? input.command : "";
        if (!cmd && typeof input.id === "string") {
          cmd = String(session.bodies.get(input.id)?.body ?? "");
        }
        const reqCwd = typeof input.cwd === "string" && input.cwd.trim() ? input.cwd.trim() : undefined;
        const effCwd = reqCwd
          ? (reqCwd.startsWith("/") ? reqCwd : join(ctx?.cwd ?? process.cwd(), reqCwd))
          : (ctx?.cwd ?? process.cwd());
        toolCallMeta.set(event.toolCallId, { command: cmd, inputText: cmd, rawInputObj: rawInputClone, cwd: effCwd, startedAt: Date.now() });
      } else if (event.toolName === "jobs") {
        const jobId = typeof input.id === "string" ? input.id : undefined;
        const jobObj = jobId ? session.jobs.get(jobId) : undefined;
        toolCallMeta.set(event.toolCallId, {
          command: typeof jobObj?.command === "string" ? jobObj.command : undefined,
          inputText: serializedInputText,
          rawInputObj: rawInputClone,
          cwd: typeof jobObj?.cwd === "string" ? jobObj.cwd : (ctx?.cwd ?? process.cwd()),
          startedAt: Date.now(),
        });
      } else if (event.toolName === "read") {
        const paths: string[] = [];
        if (typeof input.path === "string" && input.path.trim()) paths.push(input.path.trim());
        if (Array.isArray(input.paths)) {
          for (const p of input.paths) {
            if (typeof p === "string" && p.trim()) paths.push(p.trim());
          }
        }
        if (paths.length > 0) {
          toolCallMeta.set(event.toolCallId, { paths, inputText: serializedInputText, rawInputObj: rawInputClone, startedAt: Date.now() });
        }
      } else if (event.toolName === "write") {
        try {
          if (typeof input.content === "string" && (input.content.includes("{{@") || input.content.includes("\\{{@"))) {
            const writeRes = expandFileWriteContent(input.content, frameStoreFor(ctx), pipeOpts);
            input.content = writeRes.text;
            if (writeRes.expanded) markUsedPingOrPipe(input);
          }
        } catch (err) {
          return { block: true, reason: err instanceof Error ? err.message : String(err) };
        }
        toolCallMeta.set(event.toolCallId, {
          paths: typeof input.path === "string" ? [input.path] : undefined,
          inputText: serializedInputText,
          rawInputObj: rawInputClone,
          cwd: pipeOpts.cwd,
          startedAt: Date.now(),
        });
      } else if (event.toolName === "edit") {
        try {
          if (typeof input.input === "string" && (input.input.includes("{{@") || input.input.includes("\\{{@"))) {
            const editRes = expandEditPlusLines(input.input, frameStoreFor(ctx), pipeOpts);
            input.input = editRes.text;
            if (editRes.expanded) markUsedPingOrPipe(input);
          }
        } catch (err) {
          return { block: true, reason: err instanceof Error ? err.message : String(err) };
        }
        const editedPaths: string[] = [];
        if (typeof input.input === "string") {
          for (const m of input.input.matchAll(/^\[([^#\r\n\]]+)#[0-9A-Fa-f]{4,16}\]/gm)) {
            if (m[1]?.trim()) editedPaths.push(m[1].trim());
          }
        }
        toolCallMeta.set(event.toolCallId, {
          paths: editedPaths.length > 0 ? editedPaths : undefined,
          inputText: serializedInputText,
          rawInputObj: rawInputClone,
          cwd: pipeOpts.cwd,
          startedAt: Date.now(),
        });
      } else if (event.toolName === "codemode") {
        try {
          if (input.data && typeof input.data === "object") {
            const dataRes = expandCodemodeData(input.data, frameStoreFor(ctx), pipeOpts);
            input.data = dataRes.data as Record<string, unknown>;
            if (dataRes.expanded) markUsedPingOrPipe(input);
          }
        } catch (err) {
          return { block: true, reason: err instanceof Error ? err.message : String(err) };
        }
        toolCallMeta.set(event.toolCallId, {
          inputText: typeof input.code === "string" ? input.code : serializedInputText,
          rawInputObj: rawInputClone,
          cwd: pipeOpts.cwd,
          startedAt: Date.now(),
        });
      } else if (event.toolName === "tools") {
        const reqName = typeof input.request === "string" ? input.request.trim().replace(/^tool:/i, "") : undefined;
        let delegatedAgent: string | undefined;
        if (reqName && input.arguments && typeof input.arguments === "object" && !Array.isArray(input.arguments)) {
          try {
            const innerArgs = input.arguments as Record<string, any>;
            const frames = frameStoreFor(ctx);
            if (reqName === "bash") {
              if (typeof innerArgs.stdin === "string" && (innerArgs.stdin.includes("{{@") || innerArgs.stdin.includes("\\{{@"))) {
                const stdinRes = expandBashStdin(innerArgs.stdin, frames, pipeOpts);
                innerArgs.stdin = stdinRes.text;
                if (stdinRes.expanded) {
                  markUsedPingOrPipe(innerArgs);
                  markUsedPingOrPipe(input);
                }
              }
              if (typeof innerArgs.command === "string" && (innerArgs.command.includes("{{@") || innerArgs.command.includes("\\{{@"))) {
                const cmdRes = expandBashCommandTokens(innerArgs.command, frames, pipeOpts);
                innerArgs.command = cmdRes.command;
                if (cmdRes.expanded) {
                  markUsedPingOrPipe(innerArgs);
                  markUsedPingOrPipe(input);
                }
              }
            } else if (reqName === "write") {
              if (typeof innerArgs.content === "string" && (innerArgs.content.includes("{{@") || innerArgs.content.includes("\\{{@"))) {
                const writeRes = expandFileWriteContent(innerArgs.content, frames, pipeOpts);
                innerArgs.content = writeRes.text;
                if (writeRes.expanded) {
                  markUsedPingOrPipe(innerArgs);
                  markUsedPingOrPipe(input);
                }
              }
              expandGeneralStringFieldsInPlace(innerArgs, frames, new Set(["content"]));
            } else if (reqName === "edit") {
              if (typeof innerArgs.input === "string" && (innerArgs.input.includes("{{@") || innerArgs.input.includes("\\{{@"))) {
                const editRes = expandEditPlusLines(innerArgs.input, frames, pipeOpts);
                innerArgs.input = editRes.text;
                if (editRes.expanded) {
                  markUsedPingOrPipe(innerArgs);
                  markUsedPingOrPipe(input);
                }
              }
              expandGeneralStringFieldsInPlace(innerArgs, frames, new Set(["input"]));
            } else if (reqName === "codemode") {
              if (innerArgs.data && typeof innerArgs.data === "object") {
                const dataRes = expandCodemodeData(innerArgs.data, frames, pipeOpts);
                innerArgs.data = dataRes.data as Record<string, unknown>;
                if (dataRes.expanded) {
                  markUsedPingOrPipe(innerArgs);
                  markUsedPingOrPipe(input);
                }
              }
            } else {
              const del = await handleDelegationCarrier(reqName, innerArgs, event.toolCallId);
              delegatedAgent = del.agentName;
              expandGeneralStringFieldsInPlace(innerArgs, frames, del.handledField ? new Set([del.handledField]) : undefined);
            }
          } catch (err) {
            return { block: true, reason: err instanceof Error ? err.message : String(err) };
          }
        }
        activeToolsCalls.set(event.toolCallId, {
          request: reqName,
          agentName: delegatedAgent,
          innerRecorded: new Set<string>(),
        });
        toolCallMeta.set(event.toolCallId, {
          inputText: serializedInputText,
          rawInputObj: rawInputClone,
          agentName: delegatedAgent,
          cwd: ctx?.cwd ?? process.cwd(),
          startedAt: Date.now(),
        });
      } else {
        try {
          const del = await handleDelegationCarrier(event.toolName, input, event.toolCallId);
          const delegatedAgent = del.agentName;
          if (event.toolName !== "__jeito_rt") {
            expandGeneralStringFieldsInPlace(input, frameStoreFor(ctx), del.handledField ? new Set([del.handledField]) : undefined);
          }
          toolCallMeta.set(event.toolCallId, {
            inputText: typeof input.task === "string" ? input.task : typeof input.prompt === "string" ? input.prompt : typeof input.message === "string" ? input.message : serializedInputText,
            rawInputObj: rawInputClone,
            agentName: delegatedAgent,
            cwd: ctx?.cwd ?? process.cwd(),
            startedAt: Date.now(),
          });
        } catch (err) {
          return { block: true, reason: err instanceof Error ? err.message : String(err) };
        }
      }
    }
  });
  pi.on("tool_result", async (event: { toolCallId: string; toolName?: string; isError?: boolean; content?: any[]; structuredContent?: any; details?: any }, ctx?: any) => {
    if (codemodeRoots.get(event.toolCallId) === event.toolCallId && !retainedCodemodeRoots.has(event.toolCallId)) releaseCodemodeRoot(event.toolCallId);
    const callMeta = toolCallMeta.get(event.toolCallId);
    toolCallMeta.delete(event.toolCallId);
    const releaseTopLevelTurnSlot = () => {
      if (!event.toolCallId) return;
      try {
        const sk = sessionTurnKey(ctx);
        const activeSet = activeTopLevelCallsBySession.get(sk);
        if (activeSet && activeSet.delete(event.toolCallId) && activeSet.size === 0) {
          frameStoreFor(ctx).clearTurnBoundary();
        }
      } catch {}
    };
    try {

    // Universal 100% FrameStore capture (zero-copy external_path for bash/web_fetch, tombstones for secret paths,
    // including failed bash/jobs, all web_fetch pages[0..N], grep/refs/diff/docs_search/web_search/edit/lsp_validate/read).
    let bashFrameBadge: string | undefined;
    let bashDeltaHeader: string | undefined;
    let bashElisionFrameUpgrade: string | undefined;
    let bashFailureHydration: BashFailureHydrationResult | undefined;
    let t3PingOverride: { content: Array<{ type: "text"; text: string }>; details: Record<string, unknown> } | undefined;
    let t3ReceiptFooter: string | undefined;
    let draftStashNotice: string | undefined;
    let subagentYieldNotice: string | undefined;
    try {
      const frames = frameStoreFor(ctx);
      const toolName = String(event?.toolName ?? "");
      const markInnerRecorded = (recordedTool: string) => {
        if (!recordedTool || recordedTool === "tools" || activeToolsCalls.size === 0) return;
        for (const state of activeToolsCalls.values()) {
          state.innerRecorded.add(recordedTool);
        }
      };
      const joinedText = Array.isArray(event?.content)
        ? event.content.filter((b: any) => b?.type === "text" && typeof b.text === "string").map((b: any) => b.text).join("\n")
        : "";
      if (toolName === "bash" || toolName === "jobs") {
        const logPath = event?.details?.logPath ?? event?.structuredContent?.logPath;
        const rawLogPath = resolveFullBashLogPath(event);
        const status = String(event?.details?.status ?? event?.structuredContent?.status ?? "");
        const rawExit = event?.details?.exitCode ?? event?.structuredContent?.exitCode;
        const exitCode = typeof rawExit === "number" && Number.isInteger(rawExit) ? rawExit : (event?.isError ? 1 : 0);
        const isSettled = status !== "running" && status !== "stopped" && (status === "completed" || status === "failed" || typeof rawExit === "number" || Boolean(event?.isError) || status === "");
        const command = String(callMeta?.command ?? event?.details?.command ?? event?.structuredContent?.command ?? "");
        const cwd = String(callMeta?.cwd ?? event?.details?.cwd ?? event?.structuredContent?.cwd ?? ctx?.cwd ?? process.cwd());
        const credentialFile = Boolean(command && commandTargetsCredentialFile(command));
        const norm = isSettled && command ? normalizeVerificationCommand(command, cwd) : null;
        let failureKeys: string[] | undefined;
        if (norm) {
          const rawForDiff = rawLogPath
            ? (readBoundedLogForFailureSummary(rawLogPath) || joinedText)
            : joinedText;
          failureKeys = extractVerificationFailureKeys(rawForDiff, exitCode);
        }
        const isErr = Boolean(event?.isError || exitCode !== 0 || (failureKeys && failureKeys.length > 0));
        const shAliases: string[] = [];
        if (toolName === "bash") {
          const seq = ++bashFrameSeq;
          shAliases.push("sh:last", `sh:${seq}`);
          const bodyId = typeof event?.details?.bodyId === "string" ? event.details.bodyId : "";
          if (bodyId.startsWith("sh-")) {
            const numAlias = `sh:${bodyId.slice(3)}`;
            if (!shAliases.includes(numAlias)) shAliases.push(numAlias);
          }
        }
        const recordExtras = {
          isError: isErr,
          ...(credentialFile ? { credentialFile: true } : {}),
          ...(shAliases.length > 0 ? { aliases: shAliases } : {}),
          ...(command ? { inputText: command } : {}),
          ...(event?.structuredContent !== undefined ? { structuredJson: event.structuredContent } : event?.details !== undefined ? { structuredJson: event.details } : {}),
          ...(norm ? { cmdFamily: norm.cmdFamily, cwd: norm.canonicalCwd, failureKeys } : {}),
        };
        const recorded = rawLogPath
          ? frames.record({ kind: "tool", tool: toolName, trust: "tool", externalPath: rawLogPath, payload: joinedText, ...recordExtras })
          : (joinedText ? frames.record({ kind: "tool", tool: toolName, trust: "tool", payload: joinedText, ...recordExtras }) : undefined);
        if (recorded) {
          markInnerRecorded(toolName);
          if (norm && failureKeys) {
            const delta = frames.computeCommandFamilyDelta(norm.cmdFamily, norm.canonicalCwd, recorded.canonicalId, failureKeys);
            if (delta?.header) bashDeltaHeader = delta.header;
          }
          const lineCount = joinedText ? joinedText.split(/\r?\n/).length : 0;
          if (event?.isError || event?.details?.compressed || event?.details?.truncated || lineCount >= 30) {
            bashFrameBadge = `[frame: ${recorded.canonicalId} · last:${toolName}]`;
          }
        }
        if (toolName === "bash") {
          if (event?.details?.leanElidedLines > 0 && shAliases.length >= 2 && joinedText.includes("full: frame:sh:last")) {
            bashElisionFrameUpgrade = shAliases[1];
          }
          const isCancelled = Boolean(event?.details?.cancelled || event?.structuredContent?.cancelled);
          const alreadyHydrated = joinedText.includes("[failure-context]") || joinedText.includes("Stack trace hydrated");
          if (isErr && !isCancelled && !alreadyHydrated) {
            const sourceText = joinedText || (rawLogPath ? readBoundedLogForFailureSummary(rawLogPath) : (typeof logPath === "string" && logPath ? readBoundedLogForFailureSummary(logPath) : ""));
            const stagedFreshTags = new Map(sessionFreshTags);
            const candidateHydration = hydrateBashFailureStackContext(sourceText, cwd, {
              maxFiles: BASH_FAILURE_HYDRATE_MAX_FILES,
              radius: BASH_FAILURE_HYDRATE_RADIUS,
              freshTagsByPath: stagedFreshTags,
            });
            if (candidateHydration && canClaimHookArbiter(event.toolCallId, "failure-hydration")) {
              for (const [k, v] of stagedFreshTags) sessionFreshTags.set(k, v);
              bashFailureHydration = candidateHydration;
            }
          }
        }
      } else if (toolName === "web_fetch") {
        const pages = event?.structuredContent?.pages ?? event?.details?.pages;
        const webCwd = callMeta?.cwd ?? ctx?.cwd ?? process.cwd();
        let recordedAny = false;
        if (Array.isArray(pages) && pages.length > 0) {
          for (let i = 0; i < pages.length; i++) {
            const page = pages[i];
            const cachePath = typeof page?.cachePath === "string" && page.cachePath ? page.cachePath : undefined;
            const label = typeof page?.title === "string" && page.title
              ? page.title
              : (typeof page?.url === "string" && page.url ? page.url : `web_fetch page ${i + 1}`);
            const isLastPage = i === pages.length - 1;
            const structuredForRow = isLastPage
              ? (event?.structuredContent ?? { status: "success", text: joinedText, pages })
              : { status: typeof page?.status === "string" ? page.status : "ok", text: typeof page?.text === "string" ? page.text : joinedText, pages: [page] };
            if (cachePath) {
              frames.record({
                kind: "tool",
                tool: "web_fetch",
                explicitId: "web:next",
                aliases: ["web:last", "last:web_fetch"],
                trust: "untrusted_web",
                externalPath: cachePath,
                payload: typeof page?.text === "string" ? page.text : joinedText,
                structuredJson: structuredForRow,
                cwd: webCwd,
                label,
              });
              recordedAny = true;
            } else if (page && typeof page === "object") {
              const pageBody = typeof page.text === "string" && page.text ? page.text : JSON.stringify(page, null, 2);
              frames.record({
                kind: "tool",
                tool: "web_fetch",
                explicitId: "web:next",
                aliases: ["web:last", "last:web_fetch"],
                trust: "untrusted_web",
                payload: pageBody,
                structuredJson: structuredForRow,
                cwd: webCwd,
                label,
              });
              recordedAny = true;
            }
          }
        }
        if (!recordedAny && joinedText.trim()) {
          frames.record({
            kind: "tool",
            tool: "web_fetch",
            explicitId: "web:next",
            aliases: ["web:last", "last:web_fetch"],
            trust: "untrusted_web",
            payload: joinedText,
            ...(event?.structuredContent !== undefined ? { structuredJson: event.structuredContent } : {}),
            cwd: webCwd,
          });
          recordedAny = true;
        }
        if (recordedAny) markInnerRecorded("web_fetch");
      } else if (toolName === "read") {
        const readBaseCwd = callMeta?.cwd ?? ctx?.cwd ?? process.cwd();
        recordSessionFreshFile(
          event?.structuredContent?.path ?? event?.details?.path,
          event?.structuredContent?.hash ?? event?.details?.hash,
          readBaseCwd,
        );
        const readFiles = event?.structuredContent?.files ?? event?.details?.files;
        if (Array.isArray(readFiles)) {
          for (const f of readFiles) {
            recordSessionFreshFile(f?.path, f?.hash, readBaseCwd);
          }
        }
        const candidatePaths: string[] = [];
        const singlePath = event?.details?.path ?? event?.structuredContent?.path;
        if (typeof singlePath === "string" && singlePath) candidatePaths.push(singlePath);
        const batchFiles = event?.structuredContent?.files ?? event?.details?.files;
        if (Array.isArray(batchFiles)) {
          for (const f of batchFiles) {
            if (typeof f?.path === "string" && f.path) candidatePaths.push(f.path);
          }
        }
        if (Array.isArray(callMeta?.paths)) {
          for (const p of callMeta.paths) candidatePaths.push(p);
        }
        const secretPath = candidatePaths
          .map((p) => stripReadSelectorSuffix(p))
          .find((p) => p && isSecretWorkspacePath(p));
        if (secretPath) {
          frames.record({ kind: "tool", tool: "read", trust: "tool", sourceWorkspacePath: secretPath });
          markInnerRecorded("read");
        } else if (joinedText.trim()) {
          frames.record({
            kind: "tool",
            tool: "read",
            trust: "tool",
            payload: joinedText,
            ...(event?.structuredContent !== undefined ? { structuredJson: event.structuredContent } : {}),
            cwd: readBaseCwd,
          });
          markInnerRecorded("read");
        }
      } else if (toolName === "mcp__t3-code__delegate_task" || toolName === "t3_thread_send" || toolName === "mcp__t3-code__t3_thread_send") {
        const isAsyncT3LaunchAck = (() => {
          const t = joinedText.trim();
          if (!t.startsWith("{")) return false;
          try {
            const parsed = JSON.parse(t);
            const st = String(parsed?.status ?? "").toLowerCase();
            const ws = String(parsed?.workState ?? "").toLowerCase();
            const del = String(parsed?.delivery ?? "").toLowerCase();
            if (st === "starting" || st === "running" || st === "queued") return true;
            if (ws === "working" && !parsed?.summary) return true;
            if (del === "started" || del === "steered" || del === "queued") return true;
          } catch {}
          return false;
        })();
        if (joinedText.trim() && !isAsyncT3LaunchAck) {
          const childReceipt = computeChildFramesHostReceipt(frames, {
            childSessionId: typeof event?.details?.childSessionId === "string"
              ? event.details.childSessionId
              : (typeof event?.details?.sessionId === "string"
                ? event.details.sessionId
                : (typeof event?.structuredContent?.sessionId === "string" ? event.structuredContent.sessionId : undefined)),
            threadId: typeof event?.details?.threadId === "string"
              ? event.details.threadId
              : (typeof event?.structuredContent?.threadId === "string" ? event.structuredContent.threadId : undefined),
            sinceMs: callMeta?.startedAt,
          });
          const agentName = String(event?.details?.name ?? event?.details?.agent ?? callMeta?.agentName ?? "t3-delegate").trim() || "t3-delegate";
          const receipt = childReceipt ?? {
            status: "partial" as const,
            note: "T3 MCP — child tool log unavailable",
            mutatedFiles: [],
            toolErrors: 0,
            nonZeroBashExits: [],
            testsObserved: { passed: 0, failed: 0, lastExitCode: null },
          };
          const saMeta = frames.record({
            kind: "subagent",
            name: agentName,
            trust: "subagent",
            payload: joinedText,
            ...(callMeta?.inputText ? { inputText: callMeta.inputText } : {}),
            ...(event?.structuredContent !== undefined ? { structuredJson: event.structuredContent } : {}),
            receipt,
          });
          const pingPolicy = consumePingPolicy(frames, { callId: event.toolCallId, agentName });
          if (pingPolicy) {
            const slug = saMeta.slug || slugifyAgentName(agentName);
            const pingText = formatPingReceipt({
              slug,
              meta: saMeta,
              reportBytes: Buffer.byteLength(joinedText, "utf8"),
              elapsedMs: callMeta?.startedAt ? Date.now() - callMeta.startedAt : undefined,
              receipt,
              isError: Boolean(event?.isError),
              reportText: joinedText,
            });
            t3PingOverride = {
              content: [{ type: "text", text: pingText }],
              details: {
                ...(event?.details && typeof event.details === "object" ? event.details : {}),
                frameHandle: saMeta.canonicalId,
                framePath: saMeta.blobPath,
                pingSuppressed: true,
                resultContent: joinedText,
              },
            };
          } else if (!joinedText.includes("[Host receipt:")) {
            t3ReceiptFooter = formatHostReceiptFooter(receipt, saMeta, {
              reportText: joinedText,
              reportBytes: Buffer.byteLength(joinedText, "utf8"),
            });
          }
        }
      } else if (toolName === "codemode") {
        const existingFrameId = typeof event?.details?.frameId === "string" ? event.details.frameId : undefined;
        if (!existingFrameId || !frames.resolve(existingFrameId)) {
          if (joinedText.trim()) {
            frames.record({
              kind: "tool",
              tool: "codemode",
              ...(existingFrameId ? { explicitId: existingFrameId } : {}),
              aliases: ["cm:last", "last:codemode"],
              trust: "tool",
              payload: joinedText,
            });
          }
        }
        markInnerRecorded("codemode");
      } else if (toolName === "tools") {
        const toolsState = activeToolsCalls.get(event.toolCallId);
        activeToolsCalls.delete(event.toolCallId);
        const executedViaTools = event?.details?.executedVia === "tools"
          && typeof event?.details?.executedTool === "string"
          && event.details.executedTool.trim().length > 0;
        const executedTool = executedViaTools ? String(event.details.executedTool).trim() : "";
        const isT3ViaTools =
          executedTool === "mcp__t3-code__delegate_task"
          || executedTool === "t3_thread_send"
          || executedTool === "mcp__t3-code__t3_thread_send"
          || executedTool === "mcp__t3-code__task_status"
          || executedTool === "task_status"
          || executedTool === "mcp__t3-code__t3_thread_read";
        const isT3AckOrNonChildRead = (() => {
          const t = joinedText.trim();
          if (!t.startsWith("{")) return false;
          try {
            const parsed = JSON.parse(t);
            const st = String(parsed?.status ?? "").toLowerCase();
            const ws = String(parsed?.workState ?? "").toLowerCase();
            const del = String(parsed?.delivery ?? "").toLowerCase();
            if (st === "starting" || st === "running" || st === "queued") return true;
            if (ws === "working" && !parsed?.summary) return true;
            if (del === "started" || del === "steered" || del === "queued") return true;
            if (executedTool === "mcp__t3-code__t3_thread_read" && parsed?.thread) {
              const tid = String(parsed.thread?.threadId ?? "");
              if (parsed.thread?.createdBy === "user" || !tid.includes("delegated-task")) return true;
            }
          } catch {}
          return false;
        })();
        if (isT3ViaTools && joinedText.trim() && !isT3AckOrNonChildRead) {
          const agentName = String(event?.details?.name ?? event?.details?.agent ?? toolsState?.agentName ?? callMeta?.agentName ?? "t3-delegate").trim() || "t3-delegate";
          const childReceipt = computeChildFramesHostReceipt(frames, {
            childSessionId: typeof event?.details?.childSessionId === "string" ? event.details.childSessionId : undefined,
            threadId: typeof event?.details?.threadId === "string" ? event.details.threadId : undefined,
            sinceMs: callMeta?.startedAt,
          }) ?? {
            status: "partial" as const,
            note: "T3 MCP — child tool log unavailable",
            mutatedFiles: [],
            toolErrors: 0,
            nonZeroBashExits: [],
            testsObserved: { passed: 0, failed: 0, lastExitCode: null },
          };
          const saMeta = frames.record({
            kind: "subagent",
            name: agentName,
            trust: "subagent",
            payload: joinedText,
            ...(callMeta?.inputText ? { inputText: callMeta.inputText } : {}),
            receipt: childReceipt,
          });
          const pingPolicy = consumePingPolicy(frames, { callId: event.toolCallId, agentName });
          if (pingPolicy) {
            const slug = saMeta.slug || slugifyAgentName(agentName);
            const pingText = formatPingReceipt({
              slug,
              meta: saMeta,
              reportBytes: Buffer.byteLength(joinedText, "utf8"),
              elapsedMs: callMeta?.startedAt ? Date.now() - callMeta.startedAt : undefined,
              receipt: childReceipt,
              isError: Boolean(event?.isError),
              reportText: joinedText,
            });
            t3PingOverride = {
              content: [{ type: "text", text: pingText }],
              details: {
                ...(event?.details && typeof event.details === "object" ? event.details : {}),
                frameHandle: saMeta.canonicalId,
                framePath: saMeta.blobPath,
                pingSuppressed: true,
                resultContent: joinedText,
              },
            };
          } else if (!joinedText.includes("[Host receipt:")) {
            t3ReceiptFooter = formatHostReceiptFooter(childReceipt, saMeta, {
              reportText: joinedText,
              reportBytes: Buffer.byteLength(joinedText, "utf8"),
            });
          }
        }
        const lacksExecuteTool = /Runtime context lacks ctx\.executeTool\(\)/.test(joinedText);
        const innerAlreadyRecorded = Boolean(
          executedViaTools
          && !lacksExecuteTool
          && (
            (toolsState && toolsState.innerRecorded.has(executedTool))
            || Boolean(frames.resolve(`last:${executedTool}`))
          )
        );
        if (!isT3ViaTools && !innerAlreadyRecorded && (joinedText.trim() || event?.structuredContent !== undefined)) {
          frames.record({
            kind: "tool",
            tool: "tools",
            trust: "tool",
            payload: joinedText.trim() ? joinedText : event.structuredContent,
            ...(callMeta?.inputText ? { inputText: callMeta.inputText } : {}),
            ...(event?.structuredContent !== undefined ? { structuredJson: event.structuredContent } : {}),
          });
        }
      } else if (toolName && toolName !== "__jeito_rt") {
        const maybePath = event?.details?.path ?? event?.structuredContent?.path ?? event?.details?.file;
        const cleanMaybePath = typeof maybePath === "string" ? stripReadSelectorSuffix(maybePath) : "";
        if (cleanMaybePath && isSecretWorkspacePath(cleanMaybePath)) {
          frames.record({ kind: "tool", tool: toolName, trust: "tool", sourceWorkspacePath: cleanMaybePath });
          markInnerRecorded(toolName);
        } else if (joinedText.trim() || event?.structuredContent !== undefined) {
          const trust = toolName === "web_search" ? "untrusted_web" : "tool";
          frames.record({
            kind: "tool",
            tool: toolName,
            trust,
            payload: joinedText.trim() ? joinedText : event.structuredContent,
            ...(callMeta?.inputText ? { inputText: callMeta.inputText } : {}),
            ...(event?.structuredContent !== undefined ? { structuredJson: event.structuredContent } : {}),
          });
          markInnerRecorded(toolName);
        }
      }

      // Draft-recovery for large rejected direct tool calls (>= 1,500 chars)
      const alreadySavedAsCodemodeCell = toolName === "codemode"
        && (Boolean(event?.details?.cellId) || joinedText.includes("Saved failed script as cm-"));
      if (event?.isError && callMeta?.rawInputObj && !alreadySavedAsCodemodeCell && !joinedText.includes("[Stashed rejected payload")) {
        const stashed = stashRejectedDraft(frames, toolName || "tool", callMeta.rawInputObj);
        if (stashed.notice) draftStashNotice = stashed.notice;
      }

      // Async subagent turn-yield guidance so agents never waste turns polling jobs()
      const isSubagentDispatch = !event?.isError && (
        toolName === "subagent"
        || (toolName === "tools" && event?.details?.executedTool === "subagent")
      );
      if (isSubagentDispatch && !joinedText.includes("subagents are not listed in jobs()")) {
        subagentYieldNotice = "Yield your turn to receive completion automatically; subagents are not listed in jobs().";
      }
    } catch {}

    if (t3PingOverride) {
      return t3PingOverride;
    }

    if (t3ReceiptFooter || draftStashNotice || subagentYieldNotice) {
      const baseContent = Array.isArray(event.content) ? event.content.map((b: any) => (b && typeof b === "object" ? { ...b } : b)) : [];
      if (t3ReceiptFooter) baseContent.push({ type: "text", text: `\n\n${t3ReceiptFooter}` });
      if (draftStashNotice) baseContent.push({ type: "text", text: `\n${draftStashNotice}` });
      if (subagentYieldNotice) baseContent.push({ type: "text", text: `\n${subagentYieldNotice}` });
      return {
        content: baseContent,
        ...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}),
        ...(event.details !== undefined ? { details: event.details } : {}),
      };
    }

    if (bashDeltaHeader || bashFrameBadge || bashElisionFrameUpgrade || bashFailureHydration) {
      const baseContent = Array.isArray(event.content) ? event.content.map((b: any) => (b && typeof b === "object" ? { ...b } : b)) : [];
      let changed = false;
      if (bashElisionFrameUpgrade) {
        for (let i = 0; i < baseContent.length; i++) {
          const b = baseContent[i];
          if (b?.type === "text" && typeof b.text === "string" && b.text.includes("full: frame:sh:last")) {
            baseContent[i] = { ...b, text: b.text.replace(/full: frame:sh:last\b/g, `full: frame:${bashElisionFrameUpgrade}`) };
            changed = true;
          }
        }
      }
      if (bashDeltaHeader) {
        const alreadyHasDelta = baseContent.some((b: any) => b?.type === "text" && typeof b.text === "string" && b.text.includes(bashDeltaHeader!));
        if (!alreadyHasDelta) {
          const firstTextIdx = baseContent.findIndex((b: any) => b?.type === "text" && typeof b.text === "string");
          if (firstTextIdx >= 0) {
            baseContent[firstTextIdx] = { ...baseContent[firstTextIdx], text: `${bashDeltaHeader}\n${baseContent[firstTextIdx].text}` };
          } else {
            baseContent.unshift({ type: "text", text: bashDeltaHeader });
          }
          changed = true;
        }
      }
      if (bashFailureHydration) {
        const alreadyHasFc = baseContent.some((b: any) => b?.type === "text" && typeof b.text === "string" && b.text.includes("[failure-context]"));
        if (!alreadyHasFc) {
          baseContent.push({ type: "text", text: `\n\n${bashFailureHydration.text}` });
          changed = true;
        }
      }
      if (bashFrameBadge) {
        const alreadyHasBadge = baseContent.some((b: any) => b?.type === "text" && typeof b.text === "string" && b.text.includes(bashFrameBadge!));
        if (!alreadyHasBadge) {
          baseContent.push({ type: "text", text: bashFrameBadge });
          changed = true;
        }
      }
      if (changed) {
        const nextDetails = bashFailureHydration
          ? { ...(event.details && typeof event.details === "object" ? event.details : {}), seen: bashFailureHydration.seen }
          : event.details;
        const nextStructured = bashFailureHydration && event.structuredContent && typeof event.structuredContent === "object"
          ? { ...event.structuredContent, failureContext: bashFailureHydration.failureContext }
          : event.structuredContent;
        return {
          content: baseContent,
          ...(nextStructured !== undefined ? { structuredContent: nextStructured } : {}),
          ...(nextDetails !== undefined ? { details: nextDetails } : {}),
        };
      }
    }

    if ((event?.toolName === "edit" || event?.toolName === "write") && !event?.isError) {
      const mutCwd = callMeta?.cwd ?? ctx?.cwd ?? process.cwd();
      recordSessionFreshFile(event?.structuredContent?.path ?? event?.details?.path, event?.structuredContent?.hash ?? event?.details?.hash, mutCwd);
      const mutFiles = event?.structuredContent?.files ?? event?.details?.files;
      if (Array.isArray(mutFiles)) {
        for (const f of mutFiles) recordSessionFreshFile(f?.path, f?.hash, mutCwd);
      }
      if (activeV8Repls.size > 0 && Array.isArray(callMeta?.paths) && callMeta.paths.length > 0) {
        for (const replClient of activeV8Repls.values()) {
          void replClient.notifyRepoMutation(callMeta.paths).catch(() => {});
        }
      }
      try {
        const sharedStore = getSharedCodemodeStore(session, ctx);
        const saved = loadSavedProbes(sharedStore.dir);
        if (saved.length > 0) {
          const summary = await runSavedProbes(sharedStore.dir, { cwd: ctx?.cwd });
          if (summary.summaryLine) {
            const baseContent = Array.isArray(event.content) ? event.content : [];
            return {
              content: [...baseContent, { type: "text", text: `\n${summary.summaryLine}` }],
              ...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}),
            };
          }
        }
      } catch {}
    }
    return undefined;
    } finally {
      releaseTopLevelTurnSlot();
    }
  });
  pi.on("message_end", (event: any, ctx?: any) => {
    try {
      const msg = event?.message;
      if (!msg || typeof msg !== "object") return undefined;
      // Trigger strictly on host-emitted subagent_result custom messages (never on toolResult/user/assistant text).
      if (msg.customType === "subagent_ping") {
        if (msg.role !== undefined && msg.role !== "custom") return undefined;
        const details = msg.details && typeof msg.details === "object" ? msg.details : {};
        const agentName = String(details.name ?? details.agent ?? "").trim() || undefined;
        const callId = typeof details.toolCallId === "string" ? details.toolCallId : undefined;
        if (agentName || callId) {
          clearPingPolicy(frameStoreFor(ctx), { callId, agentName });
        }
        return undefined;
      }
      if (msg.customType !== "subagent_result") return undefined;
      if (msg.role !== undefined && msg.role !== "custom") return undefined;

      const isStringContent = typeof msg.content === "string";
      const rawText = isStringContent
        ? msg.content
        : Array.isArray(msg.content)
          ? msg.content.filter((b: any) => b?.type === "text" && typeof b.text === "string").map((b: any) => b.text).join("\n")
          : "";
      if (rawText.includes("[Host receipt:")) return undefined;

      const details = msg.details && typeof msg.details === "object" ? msg.details : {};
      // Read sessionFile strictly from host-supplied details; never parse session="..." from untrusted message text.
      const rawSessionFile = typeof details.sessionFile === "string" && details.sessionFile.trim()
        ? details.sessionFile.trim()
        : undefined;
      const checkedSession = resolveAllowedSubagentSessionFile(rawSessionFile, options);
      const sessionFile = checkedSession.ok ? checkedSession.realPath : rawSessionFile;
      const agentName = String(details.name ?? details.agent ?? "subagent").trim() || "subagent";

      const { fullReportText, receipt, abbreviated } = computeSubagentHostReceipt(
        sessionFile,
        rawText,
        ctx?.cwd,
        options,
        {
          exitCode: typeof details.exitCode === "number" ? details.exitCode : undefined,
          status: typeof details.status === "string" ? details.status : undefined,
          isError: Boolean(details.isError),
          timedOut: Boolean(details.timedOut || details.status === "timeout" || details.status === "aborted"),
        },
      );
      const frames = frameStoreFor(ctx);
      const meta = frames.record({
        kind: "subagent",
        name: agentName,
        trust: "subagent",
        payload: fullReportText,
        receipt,
      });
      const pingPolicy = consumePingPolicy(frames, {
        callId: typeof details.toolCallId === "string" ? details.toolCallId : undefined,
        agentName,
      });
      if (pingPolicy) {
        const slug = meta.slug || slugifyAgentName(agentName);
        const isErr = Boolean(
          details.isError
          || details.status === "failed"
          || (typeof details.exitCode === "number" && details.exitCode !== 0),
        );
        const elapsedMs = typeof details.durationMs === "number"
          ? details.durationMs
          : typeof details.elapsedMs === "number"
            ? details.elapsedMs
            : undefined;
        const pingReceipt = formatPingReceipt({
          slug,
          meta,
          reportBytes: Buffer.byteLength(fullReportText, "utf8"),
          elapsedMs,
          receipt,
          isError: isErr,
          reportText: fullReportText,
        });
        const updatedContent = isStringContent ? pingReceipt : [{ type: "text", text: pingReceipt }];
        const updatedMessage = {
          ...msg,
          content: updatedContent,
          details: {
            ...details,
            resultContent: details.resultContent ?? fullReportText,
            frameHandle: meta.canonicalId,
            framePath: meta.blobPath,
            hostReceipt: receipt,
            pingSuppressed: true,
          },
        };
        msg.content = updatedContent;
        msg.details = updatedMessage.details;
        return { message: updatedMessage };
      }
      const shouldAutoFold = fullReportText.length > SUBAGENT_AUTO_FOLD_CHARS || rawText.length > SUBAGENT_AUTO_FOLD_CHARS;
      const reportBytes = Buffer.byteLength(fullReportText, "utf8");
      let recencyFirewall = "";
      try {
        const kv = getSharedCodemodeStore(ctx);
        const zoneMap = (kv.get("__jeito_agent_zone_map_v1__") as Record<string, string> | undefined) ?? {};
        recordSpecialistCompletion(
          {
            name: agentName,
            zone: zoneMap[agentName],
            sessionFile,
            persistent: rawText.startsWith("Persistent specialist "),
            frameHandle: meta.slug ? `sa:${meta.slug}` : meta.canonicalId,
            isError: Boolean(details.isError || details.status === "failed"),
            cwd: ctx?.cwd,
          },
          kv,
        );
        recencyFirewall = buildSubagentRecencyFirewall(agentName, ctx, kv);
      } catch {}
      const safeFullReportText = sanitizeSubagentBodyAgainstDelimiterSpoofing(fullReportText);
      const safeRawText = sanitizeSubagentBodyAgainstDelimiterSpoofing(rawText);
      const nonFoldedFooter = formatHostReceiptFooter(receipt, meta, {
        abbreviated,
        reportText: safeFullReportText,
        reportBytes,
      });
      const footerWithFirewall = recencyFirewall ? `${nonFoldedFooter}\n\n${recencyFirewall}` : nonFoldedFooter;
      const finalBodyText = shouldAutoFold
        ? `${formatFoldedSubagentEnvelope({
            agentName,
            fullReportText: safeFullReportText,
            meta,
            receipt,
            abbreviated,
          })}${recencyFirewall ? `\n\n${recencyFirewall}` : ""}`
        : `${safeRawText}\n\n${footerWithFirewall}`;
      const updatedContent = isStringContent
        ? finalBodyText
        : shouldAutoFold
          ? [{ type: "text", text: finalBodyText }]
          : [...(Array.isArray(msg.content) ? msg.content : []), { type: "text", text: `\n\n${footerWithFirewall}` }];
      const updatedMessage = {
        ...msg,
        content: updatedContent,
        details: {
          ...details,
          ...(shouldAutoFold ? { resultContent: details.resultContent ?? fullReportText, autoFolded: true } : {}),
          ...(meta.sectionIndex ? { sectionIndex: meta.sectionIndex } : {}),
          frameHandle: meta.canonicalId,
          framePath: meta.blobPath,
          hostReceipt: receipt,
        },
      };
      msg.content = updatedContent;
      msg.details = updatedMessage.details;
      return { message: updatedMessage };
    } catch {
      return undefined;
    }
  });
  const cancelBeforeBranchChange = async (_event: any, ctx: any) => {
    try { await session.cancelCodemodeJobs(); }
    catch (error) {
      ctx.ui?.notify?.(error instanceof Error ? error.message : String(error), "error");
      return { cancel: true };
    }
  };
  for (const event of ["session_before_switch", "session_before_fork", "session_before_tree"]) pi.on(event, cancelBeforeBranchChange);
  pi.on("session_start", (_event: any, ctx: any) => {
    if (typeof ctx?.cwd === "string" && ctx.cwd.trim()) {
      try {
        const sessionStack = setActiveWorkspaceStackContext(detectWorkspaceStackSync(ctx.cwd));
        if (
          sessionStack
          && sessionStack.cwd !== lastTextbookStackCwd
          && registeredCodemodeTool
          && typeof registeredCodemodeTool.description === "string"
        ) {
          registeredCodemodeTool.description = refreshCodemodeDescriptionForStack(
            registeredCodemodeTool.description,
            sessionStack,
          );
          lastTextbookStackCwd = sessionStack.cwd;
        }
      } catch {}
    }
    // This event already belongs to the new session. Old caller IDs must not
    // select raw output there, even if cancellation of old work fails.
    codemodeRoots.clear(); retainedCodemodeRoots.clear();
    toolCallMeta.clear();
    activeToolsCalls.clear();
    sessionFreshTags.clear();
    announcedSavedToolsCwds.clear();
    capabilityLedger.reset();
    session.clearCodemodeCells();
    const nextSid = ctx?.sessionManager?.getSessionId?.();
    if (activeSessionKey && activeSessionKey !== nextSid) {
      try { closeEvidenceStore(activeSessionKey); } catch {}
      if (activeV8Repls.size > 0) {
        const oldRepls = [...activeV8Repls.values()];
        activeV8Repls.clear();
        for (const oldRepl of oldRepls) {
          void oldRepl.dispose().catch(() => {});
        }
      }
    }
    activeSessionKey = typeof nextSid === "string" && nextSid.trim() ? nextSid : undefined;
    session.setSessionId(nextSid);
    try { gcExpiredFrameSessions(); } catch {}
    try {
      if (nextSid) frameStoreFor(ctx);
    } catch {}
    return session.cancelCodemodeJobs();
  });
  pi.registerEntryRenderer?.("job-done", renderJobDoneEntry);

  pi.registerTool({
    name: "bash",
    label: "bash",
    renderShell: "self",
    renderCall: renderBashCall,
    renderResult: renderBashResult,
    outputSchema: SHELL_OUTPUT_SCHEMA,
    prepareLoadout(loadout: any) {
      const delegationTools = new Set([
        "subagent",
        "subagent_send",
        "subagent_resume",
        "mcp__t3-code__delegate_task",
        "t3_thread_send",
        "mcp__t3-code__t3_thread_send",
      ]);
      const spawnTools = new Set(["subagent", "mcp__t3-code__delegate_task"]);
      const SUBAGENT_ARCHETYPE_SENTINEL = "Subagent 6-Archetype Prompting";
      const SUBAGENT_ARCHETYPE_GUIDELINES = [
        "Subagent 6-Archetype Prompting (match task type; pass {{@sa:...}}/{{@prompt:last}}/attach instead of pasting 100L prose):",
        "- Brainstorm: give goal + constraints + 'treat sketch as Hypothesis #0; propose 2-3 competing mechanisms incl. subtraction'; omit preferred winner.",
        "- Research: give exact decision to unblock + date/scope bounds + primary-source bar; omit leading thesis.",
        "- Red-Team: pass artifact/diff handle + invariants to break; omit author rationale or 'check if this looks good'.",
        "- Architecture: give non-negotiable constraints + seam boundaries + >=2 options; omit pre-baked file lists.",
        "- Implementation: give exact disjoint file scope + acceptance check + 'STOP on public contract fork'; omit unrelated history.",
        "- Blind Validation: pass verbatim user prompt ({{@prompt:last}}) + target artifact/diff ONLY; omit parent hypotheses or builder commentary.",
        "Long-report contract: ask children writing >3 KB reports to start with a <=25L <brief>...</brief> (verdict, key artifacts, Open Doubts / Fragile Seams); full tables save intact at sa:<slug>.",
      ];
      const seenTools = [
        ...(Array.isArray(loadout?.declared) ? loadout.declared : []),
        ...(Array.isArray(loadout?.registered) ? loadout.registered : []),
        ...(Array.isArray(loadout?.callable) ? loadout.callable : []),
      ];
      const isRestrictedForWorktree = (execCtx?: any) =>
        isRestrictedReadOnlyContext(
          execCtx,
          typeof pi?.getActiveTools === "function" ? pi.getActiveTools() : loadout?.callable,
        );
      for (const tool of seenTools) {
        if (tool && (tool.name === "worktree_list" || tool.name === "worktree_remove")) {
          wrapHerdrWorktreeTool(tool, isRestrictedForWorktree);
        }
        if (!tool || !delegationTools.has(tool.name)) continue;
        const params = tool.parameters;
        if (!params || typeof params !== "object" || params.type !== "object") continue;
        const props = params.properties;
        if (!props || typeof props !== "object" || Object.isFrozen(props)) continue;
        if (!Object.prototype.hasOwnProperty.call(props, "delivery")) {
          props.delivery = {
            type: "string",
            enum: ["inline", "ping"],
            description: 'Delivery mode: "inline" (default) returns the full child report; "ping" saves the full report in FrameStore (sa:<slug>) and returns a compact <=350B receipt.',
          };
        }
        if (!Object.prototype.hasOwnProperty.call(props, "attach")) {
          props.attach = {
            type: "array",
            items: { type: "string" },
            description: 'Zero-copy frame or file attachments prepended to the task/message (e.g. ["prompt:last", "sa:builder", "file:src/a.ts"]).',
          };
        }
        if (spawnTools.has(tool.name) && !Object.isFrozen(tool)) {
          const existing = Array.isArray(tool.promptGuidelines) ? tool.promptGuidelines : [];
          const alreadyInjected = existing.some(
            (line: unknown) => typeof line === "string" && line.includes(SUBAGENT_ARCHETYPE_SENTINEL),
          );
          if (!alreadyInjected) {
            tool.promptGuidelines = [...existing, ...SUBAGENT_ARCHETYPE_GUIDELINES];
          }
        }
      }
      return undefined;
    },
    description: "Run shell commands with zero-copy `stdin: \"{{@<ns>:<selector>}}\"` piping (0 shell quoting / 0 RCE), `# @patch sh-N:A..B` in-place cell patching, and `background: true` -> `jobs({ untilMatch })` event-driven waits — for builds, tests, git, and processes. Prefer read/grep/find/refs/edit for structured code and doc inspection or mutation. `mode: \"auto\"` (default) preserves short outputs (<=45 lines / <=12 KB), valid JSON/HTML/XML, short git status/diff, and compiler/test failures verbatim, uses actual raw capture inside native codemode, and stamps `[elided NL · full: frame:sh:K or bash({ mode: \"raw\" })]` on large compressed logs; explicit `lean`/`raw` overrides `auto` (`raw: true` remains a compatibility alias). Soft waits never kill.",
    promptSnippet: "default: bash({command}); pipe: bash({command,stdin:'{{@cm:last.json}}'}); patch: bash({command:'# @patch sh-1:1..10\\n...'}); bg: bash({command,background:true}) -> jobs({id,untilMatch:'Listening|FAIL'})",
    promptGuidelines: [
      "mode:auto preserves short outputs (<=12 KB) and compiler/test failures verbatim, uses actual raw capture inside native codemode, and compresses large streams while keeping the full session log recoverable on disk. Explicit lean/raw overrides auto.",
      "A fresh multiline command becomes a reusable sh-N cell; a first comment near the top becomes its scanning subtitle.",
      "Reuse a recent sh-N unchanged when it preserves known-good structure. Use list/show only when the cell id or content is uncertain; clone creates a separately named copy.",
      "wait is a soft foreground window, never a kill timeout. Foreground work that gates the next safe action; otherwise use background:true when useful independent work remains. A command that outlives wait also returns job-N.",
      "Poll a job before the first dependent action or completion claim. If concurrent work changed an input or shared state the job exercised, treat its result as stale. Completion cards are TUI-only status and never trigger or inform the model.",
      "A preview marker identifies omitted bytes and the exact session log. Inspect that path with read/search or a targeted Bash command before making a claim that depends on omitted output.",
      "Prefer runner-native quiet or concise test/build output in addition to LeanCTX handling; preserve exit status and failure diagnostics.",
      "Poll job-N with jobs({id,wait,delta:true}); filter narrows output and signal controls the whole process group."
    ],
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        command: {
          type: "string",
          description: "Fresh command/script to run. Best for one-liners, genuinely new scripts, tiny throwaways, first versions, or broad rewrites. Before resending a similar multiline command, check whether a recent sh-N is a better starting point."
        },
        id: {
          type: "string",
          description: "Saved scratch-cell id like sh-1, or clone form old:new such as sh-1:sh-copy. Use for unchanged reruns, source display, or a separately named copy."
        },
        action: {
          type: "array",
          items: { type: "string", enum: ["run", "show", "clone", "list"] },
          description: "Actions for saved scripts. 'list' shows saved scratch cells. 'run' executes unchanged; 'show' prints numbered source and never runs; 'clone' copies old:new before an optional run. run and show are mutually exclusive."
        },
        background: {
          type: "boolean",
          description: "Run as job immediately. With saved scripts, requires action:['run']."
        },
        wait: {
          type: "number",
          description: "Soft foreground seconds before returning job-N (default 10); never kills. With saved scripts, requires action:['run']."
        },
        mode: {
          type: "string", enum: ["auto", "lean", "raw"],
          description: "auto (default): preserves short outputs (<=12 KB) and compiler/test failures verbatim, uses actual raw capture inside native codemode, and keeps full logs recoverable on large streams. lean/raw overrides auto. Contradictory explicit mode/raw is rejected."
        },
        raw: {
          type: "boolean",
          description: "Compatibility output selection: true means raw; false means lean. Prefer mode. Cannot contradict explicit mode (including its auto selection)."
        },
        cwd: {
          type: "string",
          description: "Optional working directory (absolute or relative to the workspace cwd). Verified to exist; never mutates the host process cwd."
        },
        stdin: {
          type: "string",
          description: "Optional UTF-8 string streamed directly to child fd 0 (supports {{@<ns>:<selector>}} expansion with 0 quoting and 0 RCE)."
        },
      }
    },
    prepareArguments(args: unknown) {
      const norm = normalizeBashArgs(args) as any;
      const rawCmd = args && typeof args === "object" && typeof (args as any).command === "string"
        ? (args as any).command
        : (norm && typeof norm === "object" && typeof norm.command === "string" ? norm.command : "");
      if (/^[ \t]*#[ \t]*@patch\b/m.test(rawCmd)) {
        const sym = Symbol.for("pi.agent.codemode.usedPatchDirective.v1");
        try { if (args && typeof args === "object") Object.defineProperty(args, sym, { value: true, enumerable: false, configurable: true }); } catch {}
        try { if (norm && typeof norm === "object") Object.defineProperty(norm, sym, { value: true, enumerable: false, configurable: true }); } catch {}
      }
      return norm;
    },
    async execute(_tid, rawParams, signal, onUpdate, ctx) {
      const p = normalizeBashArgs(rawParams);
      return session.executeBash(p, signal, ctx, { onUpdate, insideCodemode: codemodeRoots.has(ctx?.toolCallId ?? _tid) || Boolean(ctx?.insideCodemode) });
  } });

  pi.registerTool({ name: "jobs", label: "jobs", outputSchema: SHELL_OUTPUT_SCHEMA, renderShell: "self", renderCall: renderJobsCall, renderResult: renderJobsResult,
    description: "Wait on, inspect, or signal background command and script jobs without sleep/poll loops. Supports live output-stream wake regex (`untilMatch`), multi-job event barriers (`ids` + `mode: 'all' | 'any'`), bounded `delta`/`filter`/`lines` log views naming the exact session log, and whole process-group control (`signal: 'term' | 'kill' | 'stop' | 'cont'`). Soft waits (up to 600s) never kill jobs; omit `id`/`ids` to list active jobs.",
    promptSnippet: "jobs({id,wait:60,delta:true,untilMatch:'Listening|FAIL'}) · barrier: jobs({ids:['job-1','job-2'],mode:'all',wait:180}) · stop: jobs({id,signal:'term'})",
    promptGuidelines: [
      "Call jobs({}) to list active command and script jobs. Inspect a gating job before claiming completion; a completion card is human status, not model evidence.",
      "Use jobs({id:'job-1',wait:30,delta:true}) or multi-job barriers jobs({ids:['job-1','job-2'],mode:'all',wait:120,untilMatch:'FAIL|ERROR|Listening on'}) instead of repeated sleep/poll loops.",
      "Use lines for recent output and filter for regex matches. Filtered previews name the complete unfiltered log. Script nativeUpdate is the latest unread call-state snapshot, returned once even without delta:true; intervening updates coalesce. Failed/cancelled reads and listings do not consume it. Native final data remains in nativeResult; completed media is emitted once.",
      "term/kill cancel native scripts and their awaited Bash work, or signal the command's complete process group. stop/cont are command-only. Poll once for terminal status; cancelling inspection never cancels the job.",
    ], parameters: { type: "object", additionalProperties: false, properties: {
      id: { type: "string", description: "Single job id, e.g. job-1. Omit (along with ids) to show active jobs." },
      ids: { type: "array", items: { type: "string" }, description: "Multiple job ids to wait across in one barrier call, e.g. ['job-1', 'job-2']." },
      mode: { type: "string", enum: ["all", "any"], description: "Barrier mode when ids is given: 'all' (default, wait until all settle) or 'any' (wake as soon as the first job settles)." },
      wait: { type: "number", minimum: 0, maximum: MAX_JOBS_WAIT_SECONDS, description: "Soft wait up to N seconds (max 600s / 10m); expiry never cancels jobs (defaults to 30 when polling id/ids without signal)." },
      untilMatch: { type: "string", description: "Regex watched live on job output streams — wakes immediately when matched (e.g. 'FAIL|ERROR|Listening on')." },
      delta: { type: "boolean", description: "Only text since the previous delta read; bounded previews advance to the reported snapshot end" },
      filter: { type: "string", description: "Regex filter for output lines; bounded matches retain the complete unfiltered log path" },
      lines: { type: "number", minimum: 1, description: "Return only the final N output lines after delta and filter selection; byte bounds still apply" },
      signal: { type: "string", enum: ["term", "kill", "stop", "cont"], description: "term/kill cancel either job kind; stop/cont signal command process groups only" },
    } },
    prepareArguments(args: unknown) { return normalizeJobsArgs(args) as any; },
    async execute(_tid, rawParams, signal) {
      const p = normalizeJobsArgs(rawParams) as any;
      const hasTarget = Boolean(p && (p.id || (Array.isArray(p.ids) && p.ids.length > 0)));
      const effective = hasTarget && !p.signal && p.wait === undefined ? { ...p, wait: 30 } : p;
      return session.executeJobs(effective, signal);
    } });
  registerShellBridgeOps({
    appendEntry: (type, data) => pi.appendEntry?.(type, data),
    session,
    getRegisteredTools,
    getActiveTools: () => (typeof pi?.getActiveTools === "function" ? pi.getActiveTools() : undefined),
  });
  pi.registerTool({
    name: "__jeito_rt",
    label: "__jeito_rt",
    description: "Internal codemode runtime bridge.",
    exposure: "deferred",
    defaultActive: false,
    parameters: {
      type: "object",
      properties: {
        op: { type: "string" },
        args: {},
      },
      required: ["op"],
    },
    outputSchema: { type: "object", additionalProperties: true },
    async execute(_tid: string, params: { op: string; args?: any }, signal: AbortSignal | undefined, onUpdate: any, ctx: any) {
      const op = String(params?.op ?? "");
      const root = codemodeRoots.get(ctx?.toolCallId ?? _tid);
      if (root && op) {
        const capName = op === "git_query" && params?.args?.action
          ? `git.${String(params.args.action).toLowerCase()}`
          : op === "gh_query" && params?.args?.action
            ? `gh.${String(params.args.action).toLowerCase()}`
            : op;
        capabilityLedger.record(root, capName);
      }
      onUpdate?.({ content: [{ type: "text", text: `[__jeito_rt:${op}] running...` }], details: { op } });
      const capCheck = checkBridgeOpCapability(op, ctx?.tools, params?.args);
      if (!capCheck.ok) {
        return {
          content: [{ type: "text", text: JSON.stringify(capCheck) }],
          structuredContent: capCheck,
          details: {},
        };
      }
      const handler = resolveBridgeHandler(getCodemodeBridge(), op);
      if (typeof handler !== "function") {
        const payload = { ok: false, error: `Bridge op '${op}' unavailable (ensure @alehdezp/codeweave-pi is loaded)` };
        return {
          content: [{ type: "text", text: JSON.stringify(payload) }],
          structuredContent: payload,
          details: {},
        };
      }
      const raw = await handler(params?.args ?? {}, ctx, signal);
      if (raw && typeof raw === "object" && !Array.isArray(raw) && "__seen" in raw) {
        const { __seen, ...clean } = raw;
        return {
          content: [{ type: "text", text: JSON.stringify(clean) }],
          structuredContent: clean,
          details: { seen: __seen },
        };
      }
      const payload = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : { ok: true, value: raw };
      return {
        content: [{ type: "text", text: JSON.stringify(payload) }],
        structuredContent: payload,
        details: {},
      };
    },
  });
  pi.on("session_shutdown", async () => {
    const hooks = (globalThis as Record<symbol, unknown>)[preHibernateHooksKey];
    if (hooks instanceof Set) hooks.delete(disposeActiveV8Repls);
    if (activeSessionKey) {
      try { closeEvidenceStore(activeSessionKey); } catch {}
      try { cleanupSessionLabs(activeSessionKey); } catch {}
      activeSessionKey = undefined;
    }
    if (activeV8Repls.size > 0) {
      const replsToClose = [...activeV8Repls.values()];
      activeV8Repls.clear();
      for (const replToClose of replsToClose) {
        try { await replToClose.dispose(); } catch {}
      }
    }
    activeToolsCalls.clear();
    await session.dispose(); codemodeRoots.clear(); retainedCodemodeRoots.clear();
  });
}
