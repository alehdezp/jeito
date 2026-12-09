import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, delimiter, isAbsolute, join, relative, resolve, sep } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { StringDecoder } from "node:string_decoder";
import { computeDigest, computeTag, snapshots, type SnapshotBlock } from "../core/snapshot-store.ts";
import { canonicalMutationPath, expandTilde } from "../core/path-resolve.ts";
import { resolveToolCwd } from "../core/path-resolve.ts";
import { buildLabChildEnv, findActiveLabForPath, formatLabReceiptTag } from "../core/lab-workspace.ts";
import { applyPatch, blocksAfterEdit } from "../core/patch-apply.ts";
import { normalizeToLF, splitLogicalLines } from "../core/text-normalize.ts";
import { shiftRows } from "../core/mutation-result.ts";
import { appendMutationWarning } from "../core/write-core.ts";
import { S } from "../core/schema.ts";
import { renderEditCall, renderEditResult } from "../core/tui-render.ts";
import { scheduleQmdDocsRefresh } from "../core/qmd-docs-refresh.ts";
import { invalidateCorpusCache } from "../core/navigation-corpus-policy.ts";
import { clearEdgesFooterShown, invalidateEdgesCache } from "../core/edges-footer.ts";
import { referenceTokenCount } from "../core/harness-result.ts";
import { rejectObsoleteNavigationParams } from "../core/navigation-clean.ts";
import { asToolCallValidationError, boundedInvalidToolCallResult, ToolCallValidationError } from "../core/tool-call-contract.ts";
import { EDIT_OUTPUT_SCHEMA, structuredEditError, structuredEditResult, validationIssue, type EditVerifyResult } from "../core/structured-output.ts";
import { attachGitHeadShiftNotice } from "../core/git-head-guard.ts";
import { detectProjectRoot } from "../core/project-root.ts";
import { normalizeEditArgs } from "../core/intent-normalizer.ts";
import { syncGraphPathsInBackground } from "../core/pi-nav-native.ts";
import { findAffectedTests, formatAffectedTestsHint, type AffectedTestTarget } from "../core/affected-tests.ts";
import { commitShadowEdit, simulateShadowEdit } from "../core/shadow-workspace.ts";
import { evaluateDiffAttackSurfaceReceipt, type AttackSurfaceFileInput } from "../core/seam-digest.ts";
import { primeSubfolderConventions } from "../core/subfolder-conventions.ts";
import { validateLandedSyntax } from "../core/syntax-validation.ts";
import { getSessionSeenLedger } from "../core/session-seen-ledger.ts";
import { markSubtreePulseShown, peekSubtreePulseForSession } from "../core/frozen-project-map.ts";

const EDIT_VERIFY_TIMEOUT_MS = 90_000;
const EDIT_VERIFY_MAX_BYTES = 256 * 1024;
const FAILURE_CONTEXT_MAX_FILES = 3;
const FAILURE_CONTEXT_RADIUS = 4;
const FAILURE_CONTEXT_MAX_FILE_BYTES = 2 * 1024 * 1024;
const ANSI_SGR_RE = /\x1b\[[0-9;]*m/g;
export const SNAPSHOT_AUTHORITY_BRIDGE_KEY = Symbol.for("pi.agent.jeito.snapshotAuthority.v1");
const USED_PING_OR_PIPE_SYMBOL = Symbol.for("pi.jeito.usedPingOrPipe.v1");
const EXPAND_EDIT_INPUT_KEY = Symbol.for("pi.jeito.expandEditInput.v1");
const SCRATCH_CELL_BRIDGE_KEY = Symbol.for("pi.jeito.scratchCellBridge.v1");
const SCRATCH_CELL_ID_RE = /^(?:cm|sh)-\d+$/i;
const PATCH_SECTION_HEADER_RE = /^\[([^#\]\r\n]+)#([0-9A-Fa-f]{6,16})\]\s*$/;

interface ParsedScratchCellSection {
  id: string;
  hash: string;
  body: string;
}

function parseScratchCellEditProgram(
  input: string,
  cwd: string,
): { kind: "none" } | { kind: "mixed"; error: string } | { kind: "scratch"; sections: ParsedScratchCellSection[] } {
  const lines = input.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  const headers: Array<{ lineIdx: number; target: string; hash: string; isScratch: boolean }> = [];
  for (let i = 0; i < lines.length; i++) {
    const m = PATCH_SECTION_HEADER_RE.exec(lines[i]!);
    if (!m) continue;
    const target = m[1]!.trim();
    const hash = m[2]!.trim().toUpperCase();
    const isScratch = SCRATCH_CELL_ID_RE.test(target) && !existsSync(resolve(cwd, target));
    headers.push({ lineIdx: i, target, hash, isScratch });
  }
  const scratchCount = headers.filter(h => h.isScratch).length;
  if (scratchCount === 0) return { kind: "none" };
  if (scratchCount !== headers.length) {
    return {
      kind: "mixed",
      error: "Edit refused: cannot mix scratch cell sections ([cm-N#HASH]/[sh-N#HASH]) with workspace file sections in one edit call.",
    };
  }
  const sections: ParsedScratchCellSection[] = headers.map((h, idx) => {
    const nextLineIdx = idx + 1 < headers.length ? headers[idx + 1]!.lineIdx : lines.length;
    const body = lines.slice(h.lineIdx + 1, nextLineIdx).join("\n");
    return { id: h.target.toLowerCase(), hash: h.hash, body };
  });
  return { kind: "scratch", sections };
}

const EXCLUDED_FAILURE_DIRS = new Set(["node_modules", "dist", ".git"]);
const SECRET_FAILURE_FILES = new Set([
  "auth.json", "mcp.json", "models.json", "credentials.json",
  "secrets.json", "secrets.yaml", "secrets.yml",
  ".npmrc", ".netrc", ".pypirc",
  "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa",
]);
const SECRET_FAILURE_DIRS = new Set([".ssh", ".aws", ".gnupg"]);

export interface FailureContextEntry {
  path: string;
  hash: string;
  line: number;
  excerpt: string;
}

export interface FailureContextSeenRecord {
  path: string;
  canonicalPath: string;
  tag: string;
  digest: string;
  intervals: Array<{ start: number; end: number }>;
}

function isSecretPath(filePath: string): boolean {
  const segments = filePath.split(/[\\/]+/).filter(Boolean);
  for (let i = 0; i < segments.length - 1; i++) {
    if (SECRET_FAILURE_DIRS.has(segments[i]!.toLowerCase())) return true;
  }
  const base = basename(filePath).toLowerCase();
  if (base === ".env" || base.startsWith(".env.")) return true;
  if (SECRET_FAILURE_FILES.has(base)) return true;
  if (/\.(?:pem|key|p12|pfx|jks)$/.test(base)) return true;
  return false;
}

function isBinaryBuffer(buf: Buffer): boolean {
  const limit = Math.min(buf.length, 8192);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function extractFailureCandidates(output: string): Array<{ rawPath: string; line: number }> {
  const candidates: Array<{ rawPath: string; line: number }> = [];
  const clean = stripAnsiSgr(output);
  for (const rawLine of clean.split(/\r?\n/)) {
    // 1. Python / pytest traceback: File "/path/to/foo.py", line 42
    const pyRe = /File\s+"([^"\r\n]+)",\s+line\s+(\d+)/g;
    for (const m of rawLine.matchAll(pyRe)) {
      const lineNum = Number(m[2]);
      if (m[1] && Number.isInteger(lineNum) && lineNum >= 1) candidates.push({ rawPath: m[1], line: lineNum });
    }
    // 2. tsc format: path/to/file.ts(42,10)
    const tscRe = /(?:^|[\s"'(\[])([^\s"'<>()[\]]+\.[A-Za-z0-9_-]+)\((\d+)(?:,\d+)?\)/g;
    for (const m of rawLine.matchAll(tscRe)) {
      const lineNum = Number(m[2]);
      if (m[1] && Number.isInteger(lineNum) && lineNum >= 1) candidates.push({ rawPath: m[1], line: lineNum });
    }
    // 3. file:// URLs or path:line(:col) from node --test, vitest, cargo, pytest, eslint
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

export function extractAndRecordFailureContext(
  output: string,
  cwd: string,
  options?: { sessionId?: string },
): { text: string; seen: FailureContextSeenRecord[]; failureContext: FailureContextEntry[] } | undefined {
  if (typeof output !== "string" || !output.trim()) return undefined;
  let realCwd: string;
  try { realCwd = realpathSync(resolve(cwd)); } catch { return undefined; }
  const candidates = extractFailureCandidates(output);
  if (candidates.length === 0) return undefined;

  const seenLedger = options?.sessionId ? getSessionSeenLedger(options.sessionId) : undefined;
  const seenCanonical = new Set<string>();
  const seenRecords: FailureContextSeenRecord[] = [];
  const failureContext: FailureContextEntry[] = [];
  const blocks: string[] = [];

  for (const cand of candidates) {
    if (failureContext.length >= FAILURE_CONTEXT_MAX_FILES) break;
    const rawPath = cand.rawPath.replace(/^[(\['"]+/, "").replace(/[)\]'"]+$/, "");
    if (!rawPath || isSecretPath(rawPath)) continue;
    const resolvedPath = isAbsolute(rawPath) ? resolve(rawPath) : resolve(realCwd, rawPath);
    if (!existsSync(resolvedPath)) continue;
    let realFile: string;
    try { realFile = realpathSync(resolvedPath); } catch { continue; }
    if (realFile === realCwd || !realFile.startsWith(realCwd + sep)) continue;
    const relPath = relative(realCwd, realFile).split(sep).join("/");
    if (!relPath || isSecretPath(relPath)) continue;
    if (relPath.split("/").some(seg => EXCLUDED_FAILURE_DIRS.has(seg))) continue;
    const canonicalPath = canonicalMutationPath(realFile);
    if (seenCanonical.has(canonicalPath)) continue;
    let st;
    try { st = statSync(realFile); } catch { continue; }
    if (!st.isFile() || st.size <= 0 || st.size > FAILURE_CONTEXT_MAX_FILE_BYTES) continue;
    let buf: Buffer;
    try { buf = readFileSync(realFile); } catch { continue; }
    if (isBinaryBuffer(buf)) continue;
    const rawText = buf.toString("utf8");
    const normalized = normalizeToLF(rawText);
    const { lines } = splitLogicalLines(normalized);
    if (lines.length === 0) continue;
    const targetLine = Math.max(1, Math.min(lines.length, cand.line));
    const from = Math.max(1, targetLine - FAILURE_CONTEXT_RADIUS);
    const to = Math.min(lines.length, targetLine + FAILURE_CONTEXT_RADIUS);
    if (seenLedger) {
      const seenCheck = seenLedger.checkNeighbor({
        canonicalPath,
        digest: computeDigest(normalized),
        start: from,
        end: to,
      });
      if (seenCheck.elide) {
        seenCanonical.add(canonicalPath);
        continue;
      }
    }
    const lineNumbers: number[] = [];
    const excerptRows: string[] = [];
    for (let n = from; n <= to; n++) {
      lineNumbers.push(n);
      excerptRows.push(`${n}:${lines[n - 1] ?? ""}`);
    }
    const snap = snapshots.record(canonicalPath, rawText, lineNumbers);
    seenCanonical.add(canonicalPath);
    const excerpt = excerptRows.join("\n");
    seenRecords.push({
      path: relPath,
      canonicalPath,
      tag: snap.tag,
      digest: snap.digest,
      intervals: [{ start: from, end: to }],
    });
    failureContext.push({
      path: relPath,
      hash: snap.tag,
      line: targetLine,
      excerpt,
    });
    blocks.push(`[${relPath}#${snap.tag}]\n${excerpt}`);
  }

  if (failureContext.length === 0) return undefined;
  return {
    text: `[failure-context]\n${blocks.join("\n\n")}`,
    seen: seenRecords,
    failureContext,
  };
}

function installSnapshotAuthorityBridge(): void {
  (globalThis as any)[SNAPSHOT_AUTHORITY_BRIDGE_KEY] = {
    extractAndRecordFailureContext,
    validateLandedSyntax,
    recordSnapshotAuthority(
      canonicalPath: string,
      text: string,
      seenLines?: Iterable<number>,
      blocks?: Iterable<SnapshotBlock>,
    ): { tag: string; digest: string } {
      const snap = snapshots.record(canonicalPath, text, seenLines, blocks);
      return { tag: snap.tag, digest: snap.digest };
    },
  };
}
installSnapshotAuthorityBridge();

const EDIT_TOOL_OUTPUT_SCHEMA = {
  ...EDIT_OUTPUT_SCHEMA,
  properties: {
    ...EDIT_OUTPUT_SCHEMA.properties,
    failureContext: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["path", "hash", "line", "excerpt"],
        properties: {
          path: { type: "string" },
          hash: { type: "string" },
          line: { type: "number" },
          excerpt: { type: "string" },
        },
      },
    },
  },
} as const;

function stripAnsiSgr(text: string): string {
  return text.replace(ANSI_SGR_RE, "");
}

/**
 * UTF-16 surrogate-safe string slice: never splits a surrogate pair (`\uD800..\uDBFF` + `\uDC00..\uDFFF`),
 * preventing unpaired lone surrogates in bounded tool output.
 */
export function sliceUtf16Safe(str: string, start?: number, end?: number): string {
  const len = str.length;
  let s = start === undefined ? 0 : start < 0 ? Math.max(0, len + start) : Math.min(len, start);
  let e = end === undefined ? len : end < 0 ? Math.max(0, len + end) : Math.min(len, end);
  if (s >= e) return "";
  if (s > 0 && s < len) {
    const c = str.charCodeAt(s);
    const prev = str.charCodeAt(s - 1);
    if (c >= 0xdc00 && c <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff) {
      s++;
    }
  }
  if (e > s && e < len) {
    const last = str.charCodeAt(e - 1);
    const next = str.charCodeAt(e);
    if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      e--;
    }
  }
  if (s >= e) return "";
  return str.slice(s, e);
}

export async function runEditVerifyCommand(command: string, cwd: string, signal?: AbortSignal): Promise<EditVerifyResult> {
  return new Promise((resolvePromise) => {
    let settled = false;
    let timedOut = false;
    let headOut = "";
    let tailOut = "";
    let anchorOut = "";
    let anchorErrorLine = "";
    let anchorCarry: string[] = [];
    let anchorPostLinesLeft = 0;
    let anchorCaptured = false;
    let overflowed = false;
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    let stdoutPendingLine = "";
    let stderrPendingLine = "";
    const { FORCE_COLOR: _fc, ...cleanEnv } = process.env;
    const env: NodeJS.ProcessEnv = /\bFORCE_COLOR\b/.test(command)
      ? { ...process.env }
      : { ...cleanEnv, NO_COLOR: "1" };
    const activeLab = findActiveLabForPath(cwd);
    if (activeLab) {
      Object.assign(env, buildLabChildEnv(activeLab, env));
    }
    const pathPrefixes: string[] = [];
    const venvBin = join(cwd, ".venv", "bin");
    if (existsSync(venvBin)) pathPrefixes.push(venvBin);
    const nodeModulesBin = join(cwd, "node_modules", ".bin");
    if (existsSync(nodeModulesBin)) pathPrefixes.push(nodeModulesBin);
    if (pathPrefixes.length > 0) {
      const pathKey = Object.keys(env).find(key => key.toLowerCase() === "path") ?? "PATH";
      env[pathKey] = [...pathPrefixes, env[pathKey] ?? ""].filter(Boolean).join(delimiter);
    }
    const child = spawn("sh", ["-c", command], {
      cwd,
      env,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const killTree = () => {
      try {
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {}
    };
    const VERIFY_TAIL_RETAIN = 4_096;
    const VERIFY_ANCHOR_RETAIN = 3_072;
    const ingestLine = (ln: string) => {
      if (!anchorCaptured || anchorPostLinesLeft > 0) {
        if (!anchorCaptured) {
          anchorCarry.push(ln);
          if (anchorCarry.length > 6) anchorCarry.shift();
          if (VERIFY_FIRST_ERROR_RE.test(ln)) {
            anchorCaptured = true;
            anchorErrorLine = ln.trim();
            const pre = anchorCarry.slice(0, -1).map(l => (l.length > 240 ? sliceUtf16Safe(l, 0, 240) : l));
            const matchedBounded = ln.length > VERIFY_ANCHOR_RETAIN ? sliceUtf16Safe(ln, 0, VERIFY_ANCHOR_RETAIN) : ln;
            const joined = [...pre, matchedBounded].join("\n");
            anchorOut = joined.length > VERIFY_ANCHOR_RETAIN
              ? sliceUtf16Safe(joined, joined.length - VERIFY_ANCHOR_RETAIN)
              : joined;
            anchorPostLinesLeft = 8;
          }
        } else if (anchorPostLinesLeft > 0) {
          const remainingAnchor = VERIFY_ANCHOR_RETAIN - anchorOut.length - 1;
          if (remainingAnchor > 0) {
            anchorOut += `\n${ln.length > remainingAnchor ? sliceUtf16Safe(ln, 0, remainingAnchor) : ln}`;
          }
          anchorPostLinesLeft--;
        }
      }
    };
    const appendText = (str: string, stream: "stdout" | "stderr") => {
      if (!str) return;
      if (!anchorCaptured || anchorPostLinesLeft > 0) {
        const combined = (stream === "stdout" ? stdoutPendingLine : stderrPendingLine) + str;
        const parts = combined.split("\n");
        const trailing = parts.pop() ?? "";
        if (stream === "stdout") stdoutPendingLine = trailing;
        else stderrPendingLine = trailing;
        for (const ln of parts) ingestLine(ln);
      }
      if (!overflowed && headOut.length + str.length <= EDIT_VERIFY_MAX_BYTES) {
        headOut += str;
        return;
      }
      if (!overflowed) {
        const remaining = Math.max(0, EDIT_VERIFY_MAX_BYTES - headOut.length);
        headOut += sliceUtf16Safe(str, 0, remaining);
        tailOut = sliceUtf16Safe(sliceUtf16Safe(headOut, -VERIFY_TAIL_RETAIN) + sliceUtf16Safe(str, remaining), -VERIFY_TAIL_RETAIN);
        overflowed = true;
      } else {
        tailOut = sliceUtf16Safe(tailOut + str, -VERIFY_TAIL_RETAIN);
      }
    };
    child.stdout?.on("data", (chunk: Buffer | string) => {
      appendText(typeof chunk === "string" ? chunk : stdoutDecoder.write(chunk), "stdout");
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      appendText(typeof chunk === "string" ? chunk : stderrDecoder.write(chunk), "stderr");
    });
    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      const flushOut = stdoutDecoder.end();
      if (flushOut) appendText(flushOut, "stdout");
      const flushErr = stderrDecoder.end();
      if (flushErr) appendText(flushErr, "stderr");
      if (stdoutPendingLine) { ingestLine(stdoutPendingLine); stdoutPendingLine = ""; }
      if (stderrPendingLine) { ingestLine(stderrPendingLine); stderrPendingLine = ""; }
      let rawOut: string;
      if (overflowed) {
        const headPart = sliceUtf16Safe(headOut, 0, Math.max(0, EDIT_VERIFY_MAX_BYTES - VERIFY_TAIL_RETAIN));
        const anchorProbe = sliceUtf16Safe(anchorErrorLine || anchorOut.trim(), 0, 160);
        const needAnchor = Boolean(
          anchorOut
          && anchorProbe
          && !headPart.includes(anchorProbe)
          && !tailOut.includes(anchorProbe),
        );
        rawOut = needAnchor
          ? `${headPart}\n...[verify middle omitted — first failure anchor]...\n${anchorOut}\n...[verify middle omitted]...\n${tailOut}`
          : `${headPart}\n...[verify middle omitted]...\n${tailOut}`;
      } else {
        rawOut = headOut;
      }
      resolvePromise({
        ok: !timedOut && exitCode === 0,
        exitCode,
        output: stripAnsiSgr(rawOut).trim(),
        ...(timedOut ? { timedOut: true } : {}),
      });
    };
    const onAbort = () => { timedOut = true; killTree(); finish(null); };
    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => { timedOut = true; killTree(); finish(null); }, EDIT_VERIFY_TIMEOUT_MS);
    timer.unref?.();
    (child as unknown as NodeJS.EventEmitter).once("error", (err: Error) => {
      appendText(err.message, "stderr");
      finish(null);
    });
    (child as unknown as NodeJS.EventEmitter).once("close", (code: number | null) => finish(code));
  });
}

const VERIFY_REPLY_HEAD = 2_000;
const VERIFY_REPLY_TAIL = 2_048;
const VERIFY_FAIL_HEAD = 700;
const VERIFY_FAIL_TAIL = 1_400;
const VERIFY_FAIL_ANCHOR_WINDOW = 2_000;
const VERIFY_FIRST_ERROR_RE = /\bERROR\b|error\[E|panicked at|\bFAIL\b|✖|Error:|AssertionError|SyntaxError/;
const VERIFY_WARN_FALLBACK_RE = /\bWARN\b/;
const VERIFY_FRAME_SEARCH_HINT = '[search full verify log: frames.search("last:edit", "error|FAIL|panicked")]';

const PASSING_TEST_LINE_RE = /^\s*(?:✔\s+|ok\s+\d+\b|test\s+\S+\s+\.\.\.\s+ok\s*$|test_[A-Za-z0-9_]+\s+\([^)]+\)\s+\.\.\.\s+ok\s*$)/;
const VERIFY_ANY_ANOMALY_RE = /(?:WARN(?:ING)?\b|DEPRECATION|(?:[A-Z][A-Za-z0-9_]*)?Error\b|\b(?:ERROR|TODO|PANIC(?:KED)?)\b|\bFAIL(?:ED|ING)?\b(?!\s*:?\s*0\b)|(?<!\b0\s)failed\b|✖)/i;

function foldAllGreenPassingLines(output: string): string {
  if (VERIFY_ANY_ANOMALY_RE.test(output)) return output;
  const lines = output.split("\n");
  const passIdxs: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (PASSING_TEST_LINE_RE.test(lines[i]!)) passIdxs.push(i);
  }
  if (passIdxs.length <= 10) return output;
  const keepSet = new Set<number>([
    ...passIdxs.slice(0, 3),
    ...passIdxs.slice(-2),
  ]);
  const elidedCount = passIdxs.length - keepSet.size;
  const out: string[] = [];
  let insertedMarker = false;
  for (let i = 0; i < lines.length; i++) {
    if (PASSING_TEST_LINE_RE.test(lines[i]!)) {
      if (keepSet.has(i)) {
        out.push(lines[i]!);
      } else if (!insertedMarker) {
        out.push(`… [${elidedCount} passing test lines elided — full log in last:edit] …`);
        insertedMarker = true;
      }
    } else {
      out.push(lines[i]!);
    }
  }
  return out.join("\n");
}

export function boundVerifyOutput(output: string, ok: boolean): string {
  if (ok) {
    const folded = foldAllGreenPassingLines(output);
    if (folded.length <= VERIFY_REPLY_HEAD + VERIFY_REPLY_TAIL) return folded;
    return `${sliceUtf16Safe(folded, 0, VERIFY_REPLY_HEAD)}\n...[verify middle omitted]...\n${sliceUtf16Safe(folded, -VERIFY_REPLY_TAIL)}`;
  }
  if (output.length <= VERIFY_REPLY_HEAD + VERIFY_REPLY_TAIL) return output;
  if (!ok) {
    const lines = output.split("\n");
    let errLineIdx = lines.findIndex(line => VERIFY_FIRST_ERROR_RE.test(line));
    if (errLineIdx < 0) {
      errLineIdx = lines.findIndex(line => VERIFY_WARN_FALLBACK_RE.test(line));
    }
    if (errLineIdx >= 0) {
      const startLine = Math.max(0, errLineIdx - 5);
      let anchorOffset = 0;
      for (let i = 0; i < startLine; i++) anchorOffset += lines[i]!.length + 1;
      let errLineOffset = anchorOffset;
      for (let i = startLine; i < errLineIdx; i++) errLineOffset += lines[i]!.length + 1;
      const effectiveAnchorStart =
        errLineOffset - anchorOffset >= Math.floor(VERIFY_FAIL_ANCHOR_WINDOW * 0.75)
          ? errLineOffset
          : anchorOffset;
      const tailStart = Math.max(0, output.length - VERIFY_FAIL_TAIL);
      const headEnd = Math.min(VERIFY_FAIL_HEAD, effectiveAnchorStart);
      const headSlice = headEnd > 0 && effectiveAnchorStart > VERIFY_FAIL_HEAD
        ? `${sliceUtf16Safe(output, 0, headEnd)}\n...[verify ${startLine} leading line(s) omitted — first failure anchor]...\n`
        : startLine > 0
          ? `...[verify ${startLine} leading line(s) omitted]...\n`
          : "";
      if (effectiveAnchorStart < tailStart) {
        // Strictly cap anchor span at effectiveAnchorStart + VERIFY_FAIL_ANCHOR_WINDOW (never emit 36KB+ single lines!)
        const anchorEnd = Math.min(tailStart, effectiveAnchorStart + VERIFY_FAIL_ANCHOR_WINDOW);
        if (anchorEnd >= tailStart) {
          return `${headSlice}${sliceUtf16Safe(output, effectiveAnchorStart)}\n${VERIFY_FRAME_SEARCH_HINT}`;
        }
        return `${headSlice}${sliceUtf16Safe(output, effectiveAnchorStart, anchorEnd)}\n...[verify middle omitted]...\n${sliceUtf16Safe(output, tailStart)}\n${VERIFY_FRAME_SEARCH_HINT}`;
      }
    }
    return `${sliceUtf16Safe(output, 0, VERIFY_REPLY_HEAD)}\n...[verify middle omitted]...\n${sliceUtf16Safe(output, -VERIFY_REPLY_TAIL)}\n${VERIFY_FRAME_SEARCH_HINT}`;
  }
  return `${sliceUtf16Safe(output, 0, VERIFY_REPLY_HEAD)}\n...[verify middle omitted]...\n${sliceUtf16Safe(output, -VERIFY_REPLY_TAIL)}`;
}

function normalizeEditWithExtras(raw: unknown): unknown {
  // Strip edit-local `lsp` before `normalizeEditArgs` (keeps `shared/intent-normalizer.ts` untouched)
  // and re-attach cleanly onto the normalized object.
  let localLsp: unknown = undefined;
  let hasLocalLsp = false;
  let inputForNormalizer = raw;
  if (raw && typeof raw === "object" && !Array.isArray(raw) && "lsp" in raw) {
    hasLocalLsp = true;
    localLsp = (raw as Record<string, unknown>).lsp;
    const copy = { ...(raw as Record<string, unknown>) };
    delete copy.lsp;
    inputForNormalizer = copy;
  }
  const normalized = normalizeEditArgs(inputForNormalizer);
  if (
    raw && typeof raw === "object" && !Array.isArray(raw)
    && normalized && typeof normalized === "object" && !Array.isArray(normalized)
  ) {
    const src = raw as Record<string, unknown>;
    const dst = { ...(normalized as Record<string, unknown>) };
    for (const key of ["cwd", "shadow", "commitShadow"] as const) {
      if (key in src && src[key] !== undefined && !(key in dst)) {
        dst[key] = src[key];
      }
    }
    if (hasLocalLsp && localLsp !== undefined) {
      dst.lsp = localLsp;
    }
    return dst;
  }
  return normalized;
}

export const editParams = S.object({
  input: S.string("The edit program. One or more [PATH#HASH] file sections, each holding operations against the file version identified by #HASH; earlier operations never renumber later anchors. Multi-file batches are all-or-nothing atomic by default (zero files write if any section fails preflight or syntax; pass ALLOW PARTIAL to opt out). When a multi-file batch fails on K < N sections while >=1 section validated cleanly, valid sections are auto-parked as `patch_draft_N` so you can retry passing ONLY `RESUME patch_draft_N` (or `[patch_draft_N]`) plus the fixed section(s) (or `DROP <path>`).\n\nChoose the edit mode that matches your intent:\n- Content-matched replacement (primary for JSX/TSX/HTML/markup and >=5-line edits): REPLACE MATCH: with -OLD and +NEW rows (write --foo for literal '-foo', and '-' or '+' alone for a blank line), OR MATCH: ... WITH: ... The matched old block must match exactly one contiguous slice in the file.\n- Block & Symbol operations (whole functions, classes, and components on any hashed file): REPLACE SYMBOL <name>:, DELETE SYMBOL <name>, INSERT BEFORE|AFTER SYMBOL <name>:, REPLACE BLOCK AT N:, DELETE BLOCK AT N, INSERT BEFORE|AFTER BLOCK AT N: — resolves structural spans automatically via native AST.\n- Line-range operations (strictly for 1–4 unambiguous visible lines): REPLACE N: or REPLACE N..M: plus +TEXT rows (optional -OLD rows paired with +NEW rows verify current lines and auto-snap unique ±2-line slips) · DELETE N or DELETE N..M · INSERT BEFORE|AFTER N: or INSERT AT START|END: plus +TEXT.\n\nCHECK LSP validates the file after it lands (already-warm language servers also report newly introduced errors inline automatically).\n\nDELETE FILE or MOVE FILE TO destination must be the only operation in its file's section.\n\nWhen [PATH#HASH] matches the file on disk, every line, block, symbol, and match operation lands atomically. If #HASH is stale, the section fails cleanly without modifying disk and returns [PATH#CURRENT_HASH] with a numbered context window around the target lines for an immediate retry.\n\nWorked examples:\n\n[src/Card.tsx#A1B2C3D4]\nREPLACE MATCH:\n-  return <div className=\"old\">{item.title}</div>;\n+  return <article className=\"card\">{item.title}</article>;\n\n[src/render.ts#B2C3D4E5]\nREPLACE SYMBOL renderCard:\n+function renderCard(item: Item): string {\n+  return frame(item.title);\n+}\nCHECK LSP"),
  verify: S.string("Optional shell check (<=90s) run in cwd ONLY when all file edits succeed — or pass verify:'auto' to automatically run reverse-graph affected tests for the edited symbols."),
  // Note: on [cm-N#HASH] / [sh-N#HASH] scratch cell edits, verify:'run' or verify:'auto' immediately executes the updated cell.
  cwd: S.string("Optional working directory (absolute or relative to session cwd) for resolving relative [PATH#HASH] paths and running verify."),
  lsp: S.boolean("Optional: when true, run LSP type validation on all landed non-deleted files after edits land (equivalent to appending CHECK LSP)."),
}, []);

export function registerEditTool(
  pi: ExtensionAPI,
  options: { isCodemodeCall?: (toolCallId: string) => boolean } = {},
): void {
  installSnapshotAuthorityBridge();
  pi.registerTool({
    name: "edit",
    label: "edit",
    renderShell: "self",
    description: "Make precise changes to files using a small program: one or more [path#hash] file sections (each [path#HASH] section lands atomically — all its operations apply together or none touch disk) with intent-matched operations: structural REPLACE BLOCK AT N: / REPLACE SYMBOL <name>: for whole functions/components, REPLACE MATCH: (-OLD / +NEW) as co-primary for nested JSX/TSX/HTML/markup, line-range REPLACE N..M: / DELETE N..M / INSERT BEFORE|AFTER N:, and relational AST sections (`[CALLERS OF file::Sym]` / `[AST glob]` with `REWRITE: pat => repl` and compiler-style exhaustiveness). When a multi-file or relational edit parks valid files on partial failure/residue, recover cleanly via `RESUME patch_draft_N` with only the fixed section instead of re-typing parked files. Optional verify runs a <=90s shell check in cwd (or verify:'auto' to run reverse-graph affected tests) ONLY when all file edits succeed. Optional cwd resolves relative [path#HASH] sections against resolve(ctx.cwd, cwd). Matching [path#hash] against current disk bytes authorizes edits directly; stale hashes fail cleanly with [path#CURRENT_HASH] and target lines. Newly introduced Tree-sitter syntax regressions refuse atomically before writing disk (pass ALLOW SYNTAX to bypass). Example: edit({input:'[src/a.ts#HASH]\\nREPLACE MATCH:\\n-  return old();\\n+  return next();', verify:'auto'}).",
    promptGuidelines: ["Use the current [path#HASH] from read, grep, write, or a prior edit result. Match the edit mode to the target: use REPLACE BLOCK AT N: / REPLACE SYMBOL <name>: for whole functions or components, REPLACE MATCH: (-OLD / +NEW) as co-primary for nested JSX/TSX/HTML/markup where repeated closing tags make line counting error-prone, and REPLACE N..M: / DELETE N..M / INSERT BEFORE|AFTER N: for concise unambiguous line-range edits. Pass verify:'auto' (or a fast test command) to combine edit + verification in one turn."],
    parameters: editParams,
    outputSchema: EDIT_TOOL_OUTPUT_SCHEMA as any,
    renderCall: renderEditCall,
    renderResult: renderEditResult,
    prepareArguments(args: unknown) { return normalizeEditWithExtras(args) as any; },
    async execute(toolCallId, rawParams: any, signal, _onUpdate, ctx) {
      const ctxCallId = typeof (ctx as any)?.toolCallId === "string" ? (ctx as any).toolCallId : undefined;
      const inCodemode = Boolean(options.isCodemodeCall?.(toolCallId) || (ctxCallId && options.isCodemodeCall?.(ctxCallId)));
      let params: any = rawParams;
      let effectiveCwd = ctx.cwd;
      try {
        params = normalizeEditWithExtras(rawParams);
        rejectObsoleteNavigationParams("edit", params, ["input", "verify", "cwd", "shadow", "commitShadow", "lsp"]);
        const hasInput = typeof params?.input === "string" && params.input.trim().length > 0;
        const hasCommitShadow = typeof params?.commitShadow === "string" && params.commitShadow.trim().length > 0;
        if (hasInput && hasCommitShadow) {
          throw new ToolCallValidationError("Cannot supply both 'input' and 'commitShadow' in the same edit call.", { received: params });
        }
        if (!hasInput && !hasCommitShadow) {
          throw new ToolCallValidationError("edit input is required (or pass commitShadow:'shd_xxx' to commit a simulated shadow).", { received: params?.input });
        }
        if (params.shadow !== undefined && typeof params.shadow !== "boolean") {
          throw new ToolCallValidationError("edit shadow must be a boolean.", { received: params.shadow });
        }
        if (params.shadow === true && hasCommitShadow) {
          throw new ToolCallValidationError("Cannot combine shadow:true with commitShadow.", { received: params });
        }
        if (params.verify !== undefined && typeof params.verify !== "string") throw new ToolCallValidationError("edit verify must be a shell command string (or 'auto').", { received: params.verify });
        if (params.lsp !== undefined && typeof params.lsp !== "boolean") throw new ToolCallValidationError("edit lsp must be a boolean.", { received: params.lsp });
        if (params.cwd !== undefined) {
          if (typeof params.cwd !== "string" || !params.cwd.trim()) {
            throw new ToolCallValidationError("edit cwd must be a non-empty directory path string.", { received: params.cwd });
          }
          effectiveCwd = resolveToolCwd(ctx.cwd, params.cwd.trim(), ctx).effectiveCwd;
          if (!existsSync(effectiveCwd) || !statSync(effectiveCwd).isDirectory()) {
            throw new ToolCallValidationError(`edit cwd does not exist or is not a directory: ${params.cwd}`, { received: params.cwd });
          }
        }
      } catch (error) {
        const invalid = boundedInvalidToolCallResult("edit", asToolCallValidationError(error, { accepted: ["{input:'[src/file.ts#A1B2C3D4]\\nREPLACE 10:\\n+new text'}", "{input:'[src/file.ts#A1B2C3D4]\\nREPLACE SYMBOL foo:\\n+new body', shadow:true}", "{commitShadow:'shd_12345678', verify:'auto'}"], guidance: ["Copy the whole-file hash and current coordinates from read or a prior edit result."], received: params }));
        return { ...invalid, structuredContent: structuredEditError(invalid.content[0].text, validationIssue(invalid)) };
      }
      // Expand inline `{{@draft:...}}` / `{{@...}}` template references before `patch-parser` validates Line 1
      // (handles direct `tools.edit(...)` calls from codemode as well as top-level calls where `tool_call` didn't pre-expand).
      if (
        typeof params.input === "string"
        && (params.input.includes("{{@") || params.input.includes("\\{{@"))
        && (rawParams as any)?.[USED_PING_OR_PIPE_SYMBOL] !== true
      ) {
        const expandEditInput = (globalThis as any)[EXPAND_EDIT_INPUT_KEY];
        if (typeof expandEditInput === "function") {
          try {
            const expanded = expandEditInput(params.input, ctx, { cwd: effectiveCwd });
            if (expanded && typeof expanded.text === "string") {
              params.input = expanded.text;
            }
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            return {
              content: [{ type: "text" as const, text: msg }],
              details: { status: "error", files: [], refreshPaths: [] },
              structuredContent: structuredEditError(msg, msg),
              isError: true,
            };
          }
        }
      }

      const sessionId = ctx.sessionManager?.getSessionId?.() ?? effectiveCwd;
      const recoverAuthority = (path: string, text: string) =>
        recoverDisplayedRows(ctx.sessionManager?.getBranch?.() ?? [], ctx.sessionManager?.getCwd?.() ?? ctx.cwd, path, text);

      // Direct edit on saved [cm-N#HASH] / [sh-N#HASH] scratch cells via Shell's global Symbol bridge
      if (typeof params.input === "string" && params.shadow !== true && !params.commitShadow) {
        const scratchPlan = parseScratchCellEditProgram(params.input, effectiveCwd);
        if (scratchPlan.kind === "mixed") {
          return {
            content: [{ type: "text", text: scratchPlan.error }],
            details: { status: "error", files: [], refreshPaths: [] },
            structuredContent: structuredEditError(scratchPlan.error, scratchPlan.error),
            isError: true,
          };
        }
        if (scratchPlan.kind === "scratch") {
          const scratchBridge = (globalThis as Record<symbol, any>)[SCRATCH_CELL_BRIDGE_KEY];
          if (!scratchBridge || typeof scratchBridge.patchCell !== "function") {
            const msg = "Edit refused: scratch cell bridge is unavailable (jeito shell extension not loaded).";
            return {
              content: [{ type: "text", text: msg }],
              details: { status: "error", files: [], refreshPaths: [] },
              structuredContent: structuredEditError(msg, msg),
              isError: true,
            };
          }
          const verifyCmdForCell = typeof params.verify === "string" ? params.verify.trim() : "";
          const outcomes: Array<any> = [];
          for (const sec of scratchPlan.sections) {
            const res = await scratchBridge.patchCell({
              id: sec.id,
              expectedHash: sec.hash,
              patchBody: sec.body,
              verify: verifyCmdForCell || undefined,
              cwd: params.cwd !== undefined ? effectiveCwd : undefined,
              ctx,
              signal,
            });
            outcomes.push(res);
            if (!res.ok) break;
          }
          const allOk = outcomes.length === scratchPlan.sections.length && outcomes.every(o => o.ok);
          const combinedText = outcomes.map(o => o.text).join("\n\n");
          const lastVerify = [...outcomes].reverse().find(o => o.verify)?.verify;
          const structuredFiles = outcomes.map(o => ({
            path: o.id,
            status: o.ok ? "edited" : "failed",
            effect: o.ok ? "modified" : "none",
            ...(o.beforeHash ? { beforeHash: o.beforeHash } : {}),
            ...(o.hash ? { hash: o.hash } : {}),
          }));
          const firstErr = outcomes.find(o => !o.ok)?.error;
          const structured = {
            ok: allOk,
            status: allOk ? ("success" as const) : ("error" as const),
            files: structuredFiles,
            text: combinedText,
            ...(lastVerify ? { verify: lastVerify } : {}),
            ...(firstErr ? { error: firstErr } : {}),
          };
          return {
            content: [{ type: "text", text: combinedText }],
            details: {
              status: allOk ? "success" : "error",
              scratchCell: true,
              files: outcomes.map(o => ({
                path: o.id,
                beforeId: o.beforeId,
                status: o.ok ? "landed" : "failed",
                effect: o.ok ? "landed" : "none",
                hash: o.hash,
                beforeHash: o.beforeHash,
              })),
              refreshPaths: [],
              ...(lastVerify ? { verify: lastVerify } : {}),
            },
            structuredContent: structured,
            isError: !allOk,
          };
        }
      }

      // Counterfactual Shadow Simulation (`shadow: true`, 0 disk writes!)
      if (params.shadow === true) {
        const sim = await simulateShadowEdit({
          cwd: effectiveCwd,
          input: params.input,
          sessionId,
          signal,
          recoverAuthority,
        });
        const structuredFiles = sim.files.map(f => ({
          path: f.path,
          status: sim.ok ? "simulated" : "failed",
          effect: "not-landed",
          beforeHash: f.beforeHash,
          hash: f.afterHash,
        }));
        const structured = {
          ok: sim.ok,
          status: sim.ok ? ("success" as const) : ("error" as const),
          files: structuredFiles,
          text: sim.text,
          ...(sim.shadowId ? { shadowId: sim.shadowId } : {}),
          ...(sim.scorecard ? { scorecard: sim.scorecard } : {}),
          ...(sim.error ? { error: sim.error } : {}),
        };
        return {
          content: [{ type: "text" as const, text: sim.text }],
          details: {
            shadow: true,
            shadowId: sim.shadowId,
            scorecard: sim.scorecard,
            files: structuredFiles,
            status: sim.ok ? "success" : "error",
          },
          structuredContent: structured,
          isError: !sim.ok,
        };
      }

      // Commit a previously simulated Shadow (`commitShadow: "shd_xxx"`)
      let result;
      let committedShadowCwd: string | undefined;
      if (typeof params.commitShadow === "string" && params.commitShadow.trim()) {
        const committed = await commitShadowEdit({
          shadowId: params.commitShadow.trim(),
          ...(params.cwd !== undefined ? { cwd: effectiveCwd } : {}),
          sessionId,
          signal,
          recoverAuthority,
          ...(params.lsp === true ? { checkLsp: true } : {}),
        });
        if (!committed.ok) {
          return {
            content: [{ type: "text" as const, text: committed.error }],
            details: { status: "error", commitShadow: params.commitShadow.trim(), drifted: committed.drifted },
            structuredContent: structuredEditError(committed.error, committed.error),
            isError: true,
          };
        }
        committedShadowCwd = committed.entry.cwd;
        result = committed.result;
      } else {
        try {
          result = await applyPatch({
            cwd: effectiveCwd, patch: params.input, signal, sessionId,
            recoverAuthority,
            ...(params.lsp === true ? { checkLsp: true } : {}),
          });
        } catch (error) {
          if (signal?.aborted && error instanceof Error && error.name === "AbortError") throw error;
          const msg = error instanceof Error ? error.message : String(error);
          return {
            content: [{ type: "text" as const, text: msg }],
            details: { status: "error", files: [], refreshPaths: [] },
            structuredContent: structuredEditError(msg, msg),
            isError: true,
          };
        }
      }
      const appliedCwd = params.cwd !== undefined ? effectiveCwd : (committedShadowCwd ?? effectiveCwd);
      const landedFiles = result.details.files.filter(file => file.effect === "landed");
      if (landedFiles.length > 0) {
        invalidateCorpusCache(appliedCwd);
        invalidateEdgesCache(appliedCwd);
        if (appliedCwd !== ctx.cwd) {
          invalidateCorpusCache(ctx.cwd);
          invalidateEdgesCache(ctx.cwd);
        }
        for (const file of landedFiles) {
          if (file.path) {
            const resolvedPath = resolve(appliedCwd, file.path);
            invalidateCorpusCache(resolvedPath);
            invalidateEdgesCache(resolvedPath);
            clearEdgesFooterShown(canonicalMutationPath(resolvedPath));
          }
        }
        const landedGraphPaths = landedFiles
          .map(file => file.path ? canonicalMutationPath(resolve(appliedCwd, file.path)) : "")
          .filter(Boolean);
        if (landedGraphPaths.length > 0) {
          syncGraphPathsInBackground(detectProjectRoot(landedGraphPaths[0]!).root, landedGraphPaths);
        }
      }
      if (result.details.refreshPaths.length > 0) {
        let warning = "";
        try { scheduleQmdDocsRefresh({ cwd: appliedCwd, paths: result.details.refreshPaths, trigger: "edit" }); }
        catch (error) { warning = `QMD refresh scheduling threw ${error instanceof Error ? error.name : "UnknownError"}.`; }
        if (warning) {
          result.text = appendMutationWarning(result.text, warning, "qmd_refresh");
          for (const file of result.details.files) file.confirmation.refresh = "unconfirmed";
        }
      }
      let replyText = result.text;
      let verifyResult: EditVerifyResult | undefined;
      let verifyFailureBridge: ReturnType<typeof extractAndRecordFailureContext>;
      let affectedTestsSummary: Record<string, unknown> | undefined;
      const verifyCmd = typeof params.verify === "string" ? params.verify.trim() : "";
      const allEditsSucceeded = result.details.status === "success"
        && result.details.files.length > 0
        && result.details.files.every(file => file.status === "landed" || file.status === "skipped");

      const extractLandedTargets = (): AffectedTestTarget[] => {
        const targets: AffectedTestTarget[] = [];
        for (const file of landedFiles) {
          if (!file.path || file.operation === "delete") continue;
          const ranges: Array<[number, number]> = [];
          for (const ch of Array.isArray(file.changes) ? file.changes : []) {
            if (ch?.application !== "applied" || !Array.isArray(ch.coordinates)) continue;
            for (const c of ch.coordinates) {
              if (typeof c?.start === "number" && typeof c?.end === "number" && c.start >= 1 && c.end >= c.start) {
                ranges.push([c.start, c.end]);
              }
            }
          }
          targets.push({
            path: resolve(appliedCwd, file.destination ?? file.path),
            ...(ranges.length > 0 ? { ranges } : {}),
          });
        }
        return targets;
      };

      if (verifyCmd && allEditsSucceeded && !signal?.aborted) {
        if (verifyCmd.toLowerCase() === "auto") {
          const affected = await findAffectedTests({
            cwd: appliedCwd,
            targets: extractLandedTargets(),
            signal,
          });
          affectedTestsSummary = {
            status: affected.status,
            tier1: affected.tier1.map(t => t.path),
            tier2: affected.tier2.map(t => t.path),
            tier3: affected.tier3.map(t => t.path),
            ...(affected.command ? { command: affected.command, runner: affected.runner } : {}),
            elapsedMs: affected.elapsedMs,
          };
          if (affected.status === "untested_surface" || !affected.command) {
            verifyResult = {
              ok: false,
              status: "untested_surface",
              exitCode: null,
              output: "untested_surface: 0 reverse-reachable tests found for the edited symbols (never fake green).",
            };
            replyText = `${replyText}\n\nVerify (auto): untested_surface — 0 reverse-reachable tests found for edited surface.`;
          } else {
            const ran = await runEditVerifyCommand(affected.command, appliedCwd, signal);
            verifyResult = {
              ...ran,
              status: ran.ok ? "ok" : ran.timedOut ? "timed_out" : "failed",
              command: affected.command,
              runner: affected.runner,
            };
            const statusTag = verifyResult.ok
              ? "ok (exit 0)"
              : verifyResult.timedOut
                ? "timed out (>90s)"
                : `failed (exit ${verifyResult.exitCode ?? "null"})`;
            const boundedOut = boundVerifyOutput(verifyResult.output, verifyResult.ok);
            replyText = `${replyText}\n\nVerify (auto → \`${affected.command}\`): ${statusTag}${boundedOut ? `\n${boundedOut}` : ""}`;
            if (!verifyResult.ok && verifyResult.output) {
              verifyFailureBridge = extractAndRecordFailureContext(verifyResult.output, appliedCwd, { sessionId });
              if (verifyFailureBridge) {
                replyText = `${replyText}\n\n${verifyFailureBridge.text}`;
              }
            }
          }
        } else {
          verifyResult = await runEditVerifyCommand(verifyCmd, appliedCwd, signal);
          const statusTag = verifyResult.ok
            ? "ok (exit 0)"
            : verifyResult.timedOut
              ? "timed out (>90s)"
              : `failed (exit ${verifyResult.exitCode ?? "null"})`;
          const boundedOut = boundVerifyOutput(verifyResult.output, verifyResult.ok);
          // Committed [path#NEW_HASH] + ±6L window + exported caller ripple ALWAYS appear first!
          replyText = `${replyText}\n\nVerify (\`${verifyCmd}\`): ${statusTag}${boundedOut ? `\n${boundedOut}` : ""}`;
          if (!verifyResult.ok && verifyResult.output) {
            verifyFailureBridge = extractAndRecordFailureContext(verifyResult.output, appliedCwd, { sessionId });
            if (verifyFailureBridge) {
              replyText = `${replyText}\n\n${verifyFailureBridge.text}`;
            }
          }
        }
      } else if (!verifyCmd && allEditsSucceeded && landedFiles.length > 0 && !signal?.aborted) {
        // Append 1-line Tier-1 affected-tests hint on unverified code edits when Tier-1 tests exist!
        try {
          const landedTargets = extractLandedTargets();
          const affected = await findAffectedTests({
            cwd: appliedCwd,
            targets: landedTargets,
            syncIfCold: false,
            signal,
          });
          const hint = formatAffectedTestsHint(affected, appliedCwd, landedTargets);
          if (hint) {
            // Tier-1 deterministic workspace fact: never suppressed by single-slot Tier-2 arbitration.
            replyText = `${replyText}\n${hint}`;
            affectedTestsSummary = {
              status: affected.status,
              tier1: affected.tier1.map(t => t.path),
              tier2: affected.tier2.map(t => t.path),
              tier3: affected.tier3.map(t => t.path),
              ...(affected.command ? { command: affected.command, runner: affected.runner } : {}),
            };
          }
        } catch {
          // Best-effort hint never blocks or fails edit.
        }
      }
      if (allEditsSucceeded && landedFiles.length > 0 && !signal?.aborted) {
        try {
          const editRoot = detectProjectRoot(appliedCwd).root;
          for (const file of landedFiles) {
            const relOrPath = file.destination ?? file.path;
            if (!relOrPath || file.operation === "delete") continue;
            const sp = peekSubtreePulseForSession(sessionId, resolve(appliedCwd, relOrPath), editRoot);
            if (sp) {
              replyText = `${sp.text}\n${replyText}`;
              markSubtreePulseShown(sp.key);
              break;
            }
          }
        } catch {
          // Best-effort subtree pulse never blocks or fails edit.
        }
        try {
          for (const file of landedFiles) {
            const relOrPath = file.destination ?? file.path;
            if (!relOrPath || file.operation === "delete") continue;
            const primed = await primeSubfolderConventions({
              sessionId,
              cwd: appliedCwd,
              targetPath: resolve(appliedCwd, relOrPath),
              signal,
              includeLocalHubWarning: true,
            });
            if (primed) {
              replyText = `${replyText}\n\n${primed.text}`;
              break;
            }
          }
        } catch {
          // Best-effort subfolder convention auto-prime never blocks or fails edit.
        }
        try {
          const receiptInputs: AttackSurfaceFileInput[] = [];
          const editedPathsForReceipt: string[] = [];
          for (const file of landedFiles) {
            const relOrPath = file.destination ?? file.path;
            if (!relOrPath || file.operation === "delete") continue;
            editedPathsForReceipt.push(relOrPath);
            const absPath = resolve(appliedCwd, relOrPath);
            if (!existsSync(absPath)) continue;
            const st = statSync(absPath);
            if (!st.isFile() || st.size > 512 * 1024) continue;
            const changedRanges: Array<[number, number]> = [];
            for (const ch of Array.isArray(file.changes) ? file.changes : []) {
              if (ch?.application !== "applied" || !Array.isArray(ch.coordinates)) continue;
              for (const c of ch.coordinates) {
                if (typeof c?.start === "number" && typeof c?.end === "number" && c.start >= 1 && c.end >= c.start) {
                  changedRanges.push([c.start, c.end]);
                }
              }
            }
            receiptInputs.push({
              path: relOrPath,
              content: readFileSync(absPath, "utf8"),
              ...(changedRanges.length > 0 ? { changedRanges } : {}),
              ...(file.hash ? { contentHash: file.hash } : {}),
            });
          }
          const receipt = evaluateDiffAttackSurfaceReceipt({
            cwd: appliedCwd,
            files: receiptInputs,
            editedPaths: editedPathsForReceipt,
            mode: "inline_edit",
          });
          if (receipt) {
            replyText = `${replyText}\n${receipt.text}`;
          }
        } catch {
          // Best-effort receipt never blocks or fails edit.
        }
      }
      const activeEditLab = findActiveLabForPath(appliedCwd);
      if (activeEditLab && landedFiles.length > 0) {
        const labTags = landedFiles
          .map((file) => formatLabReceiptTag(file.destination ?? file.path ?? "file", file.hash, activeEditLab.branch))
          .join("\n");
        replyText = `${labTags}\n${replyText}`;
      }
      const finalDetails = {
        ...result.details,
        ...(activeEditLab ? { lab: { active: true, branch: activeEditLab.branch, labRoot: activeEditLab.labRoot, baseCwd: activeEditLab.baseCwd } } : {}),
        ...(verifyResult ? { verify: verifyResult } : {}),
        ...(affectedTestsSummary ? { affectedTests: affectedTestsSummary } : {}),
        ...(verifyFailureBridge ? { seen: verifyFailureBridge.seen } : {}),
      };
      const structured = structuredEditResult({ ...result, text: replyText }, verifyResult);
      const finalStructured = {
        ...structured,
        ...(activeEditLab ? { lab: { active: true, labRoot: activeEditLab.labRoot, baseCwd: activeEditLab.baseCwd } } : {}),
        ...(affectedTestsSummary ? { affectedTests: affectedTestsSummary } : {}),
        ...(verifyFailureBridge ? { failureContext: verifyFailureBridge.failureContext } : {}),
      };
      const reply = {
        content: [{ type: "text", text: replyText }],
        details: finalDetails,
        structuredContent: finalStructured,
        isError: result.details.status === "error",
      };
      return attachGitHeadShiftNotice(reply, detectProjectRoot(appliedCwd).root);
    },
  });
}

// Cold recovery replays this branch's structured details, never rendered text:
// rows a result showed completely or wrote, keyed by content digest, carried
// through confirmed edits' islands and moved by confirmed moves. A digest names
// exact content, so known rows stay true; one memoised pass per branch head.
type Versions = Map<string, { lines: Set<number>; blocks?: SnapshotBlock[] }>;
let replayed: { cwd: string; count: number; head: unknown; known: Map<string, Versions> } | undefined;

function recoverDisplayedRows(entries: readonly any[], cwd: string, path: string, text: string): { lines: Set<number>; blocks?: SnapshotBlock[] } | undefined {
  const head = entries.at(-1)?.id ?? entries.at(-1);
  if (replayed?.cwd !== cwd || replayed.count !== entries.length || replayed.head !== head) replayed = { cwd, count: entries.length, head, known: replayBranch(entries, cwd) };
  const versions = replayed.known.get(path);
  const rows = [versions?.get(computeDigest(text)), versions?.get(computeTag(text))].filter(row => row !== undefined);
  if (!rows.length) return undefined;
  const merged = { lines: new Set(rows.flatMap(row => [...row.lines])) } as { lines: Set<number>; blocks?: SnapshotBlock[] };
  for (const row of rows) addBlocks(merged, row.blocks);
  return merged;
}

// Block certificates accumulate like rows, matching warm `mergeBlocks`.
function addBlocks(rows: { blocks?: SnapshotBlock[] }, blocks: unknown): void {
  if (!Array.isArray(blocks) || !blocks.length) return;
  const byIdentity = new Map((rows.blocks ?? []).map(block => [`${block.start}:${block.end}:${block.kind}:${block.label}`, block]));
  for (const block of blocks) if (block && Number.isInteger(block.start) && Number.isInteger(block.end)) byIdentity.set(`${block.start}:${block.end}:${block.kind}:${block.label}`, block);
  rows.blocks = [...byIdentity.values()].sort((a, b) => a.start - b.start || a.end - b.end);
}

function replayBranch(entries: readonly any[], cwd: string): Map<string, Versions> {
  const known = new Map<string, Versions>();
  const canonical = (path: unknown) => typeof path === "string" ? canonicalMutationPath(resolve(cwd, path)) : undefined;
  const version = (path: string, key: string) => {
    const versions = known.get(path) ?? known.set(path, new Map()).get(path)!;
    return versions.get(key) ?? versions.set(key, { lines: new Set() }).get(key)!;
  };
  const show = (path: string | undefined, key: unknown, intervals: unknown, blocks?: unknown) => {
    if (!path || typeof key !== "string" || !Array.isArray(intervals)) return;
    const rows = version(path, key);
    for (const interval of intervals) {
      const { start, end } = interval ?? {};
      if (Number.isSafeInteger(start) && Number.isSafeInteger(end)) for (let line = Math.max(1, start); line <= end; line++) rows.lines.add(line);
    }
    addBlocks(rows, blocks);
  };
  const take = (path: string, ...keys: unknown[]) => keys.flatMap(key => typeof key === "string" && known.get(path)?.get(key) || []);
  const replayTool = (toolName: unknown, isError: unknown, details: any) => {
    if (!details || typeof details !== "object") return;
    if (toolName === "read" && !isError) {
      // Legacy reads without a digest predate this record; they need one reread.
      for (const file of Array.isArray(details.files) ? details.files : [details]) {
        if (file && file.raw !== true && (file.status ?? "shown") === "shown") show(canonical(file.canonicalPath ?? file.path), file.digest, file.intervals, file.blocks);
      }
      if (details.seen) {
        const seenItems = Array.isArray(details.seen) ? details.seen : [details.seen];
        for (const seen of seenItems) show(canonical(seen?.canonicalPath ?? seen?.path), seen?.digest ?? seen?.tag, seen?.intervals, seen?.blocks);
      }
    } else if (((toolName === "grep" || toolName === "docs_search" || toolName === "refs" || toolName === "__jeito_rt") && !isError && details.seen) || (toolName === "bash" && details.seen)) {
      const seenItems = Array.isArray(details.seen) ? details.seen : [details.seen];
      for (const seen of seenItems) show(canonical(seen?.canonicalPath ?? seen?.path), seen?.digest ?? seen?.tag, seen?.intervals, seen?.blocks);
    } else if ((toolName === "edit" || toolName === "write") && details.schemaVersion === 1 && Array.isArray(details.files)) {
      for (const file of details.files) {
        const path = canonical(file?.path);
        if (!path || file.confirmation?.snapshot === "unconfirmed" || file.confirmation?.presentation === "unconfirmed") continue;
        for (const seen of Array.isArray(file.seen) ? file.seen : []) show(path, seen?.digest ?? seen?.tag, seen?.intervals);
        if (file.confirmation?.snapshot === "invalidated" && file.operation === "delete") known.delete(path);
        const key = file.digest ?? file.hash;
        if (file.confirmation?.snapshot !== "recorded" || file.confirmation.presentation !== "recorded" || file.effect !== "landed" || file.status !== "landed" || typeof key !== "string") continue;
        if (file.operation === "move") {
          const destination = canonical(file.destination);
          const rows = take(path, file.digest, file.hash);
          known.delete(path);
          // The destination's earlier content is gone; only the moved rows carry over.
          if (destination) known.delete(destination);
          if (destination) for (const row of rows) show(destination, key, [...row.lines].map(line => ({ start: line, end: line })), row.blocks);
          continue;
        }
        // Legacy `updated:` receipts carry metadata spans their islands omit.
        if (file.operation !== "edit" || file.metadata?.spans) continue;
        const applied = (Array.isArray(file.changes) ? file.changes : []).filter((change: any) => change?.application === "applied");
        const rows = version(path, key);
        for (const change of applied) show(path, key, change.coordinates);
        const before = take(path, file.beforeDigest, file.beforeHash);
        if (!before.length || !applied.every((change: any) => change.island && Array.isArray(change.coordinates))) continue;
        const ordered = [...applied].sort((a: any, b: any) => a.island.inputOrder - b.island.inputOrder);
        const shift = shiftRows(ordered.map((change: any) => ({ sourceStartIndex: change.island.sourceStartIndex, sourceEndIndex: change.island.sourceEndIndex, written: change.coordinates.reduce((sum: number, range: any) => sum + range.end - range.start + 1, 0) })));
        for (const { lines, blocks } of before) {
          for (const line of lines) { const row = shift.row(line); if (row !== undefined) rows.lines.add(row); }
          addBlocks(rows, blocksAfterEdit(blocks, shift, Number.POSITIVE_INFINITY));
        }
      }
      if (details.seen) {
        const seenItems = Array.isArray(details.seen) ? details.seen : [details.seen];
        for (const seen of seenItems) show(canonical(seen?.canonicalPath ?? seen?.path), seen?.digest ?? seen?.tag, seen?.intervals, seen?.blocks);
      }
    } else if (toolName === "codemode" || toolName === "codemode-deferred" || toolName === "jobs") {
      if (Array.isArray(details.codeweaveAuthority)) {
        for (const nested of details.codeweaveAuthority) {
          if (nested && typeof nested === "object" && nested.toolName !== "codemode" && nested.toolName !== "codemode-deferred" && nested.toolName !== "jobs") {
            replayTool(nested.toolName, nested.isError, nested.details);
          }
        }
      }
      if (!isError && details.seen) {
        const seenItems = Array.isArray(details.seen) ? details.seen : [details.seen];
        for (const seen of seenItems) show(canonical(seen?.canonicalPath ?? seen?.path), seen?.digest ?? seen?.tag, seen?.intervals, seen?.blocks);
      }
    }
  };
  const replay = (entry: any) => {
    const message = entry?.type === "message" && entry.message?.role === "toolResult" ? entry.message : undefined;
    if (!message) return;
    replayTool(message.toolName, message.isError, message.details);
  };
  // A malformed historical record loses only its own evidence, not the branch's.
  for (const entry of entries) try { replay(entry); } catch { /* skip this record */ }
  return known;
}

/** Compact cold-recovery record for nested codeweave calls made inside codemode. */
export function compactAuthorityRecord(toolName: string, isError: boolean, details: any): { toolName: string; isError: boolean; details: Record<string, unknown> } | undefined {
  if (!details || typeof details !== "object") return undefined;
  if (toolName === "read" && !isError) {
    const rawFiles = Array.isArray(details.files) ? details.files : [details];
    const files = rawFiles
      .filter((file: any) => file && file.raw !== true && (file.status ?? "shown") === "shown" && typeof file.digest === "string" && Array.isArray(file.intervals))
      .map((file: any) => ({
        path: file.path,
        canonicalPath: file.canonicalPath,
        digest: file.digest,
        intervals: file.intervals,
        ...(Array.isArray(file.blocks) && file.blocks.length ? { blocks: file.blocks } : {}),
        status: file.status ?? "shown",
      }));
    const seenItems = details.seen
      ? (Array.isArray(details.seen) ? details.seen : [details.seen]).filter((item: any) => item && typeof item === "object")
      : [];
    if (files.length || seenItems.length) {
      return {
        toolName,
        isError: false,
        details: {
          ...(files.length ? { files } : {}),
          ...(seenItems.length ? { seen: seenItems } : {}),
        },
      };
    }
    return undefined;
  }
  if (((toolName === "grep" || toolName === "docs_search" || toolName === "refs" || toolName === "__jeito_rt") && !isError && details.seen) || (toolName === "bash" && details.seen)) {
    const seenItems = (Array.isArray(details.seen) ? details.seen : [details.seen]).filter((item: any) => item && typeof item === "object");
    if (seenItems.length > 0) return { toolName, isError: Boolean(isError), details: { seen: seenItems } };
  }
  if ((toolName === "edit" || toolName === "write") && details.schemaVersion === 1 && Array.isArray(details.files) && details.files.length > 0) {
    const files = details.files.map((file: any) => ({
      path: file?.path,
      destination: file?.destination,
      operation: file?.operation,
      status: file?.status,
      effect: file?.effect,
      digest: file?.digest,
      hash: file?.hash,
      beforeDigest: file?.beforeDigest,
      beforeHash: file?.beforeHash,
      confirmation: file?.confirmation,
      seen: file?.seen,
      metadata: file?.metadata,
      changes: file?.changes,
    }));
    const seenItems = details.seen
      ? (Array.isArray(details.seen) ? details.seen : [details.seen]).filter((item: any) => item && typeof item === "object")
      : [];
    return { toolName, isError: Boolean(isError), details: { schemaVersion: 1, files, ...(seenItems.length ? { seen: seenItems } : {}) } };
  }
  return undefined;
}
