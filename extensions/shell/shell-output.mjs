// Reading a snapshot never changes or silently repairs the retained capture.
import { closeSync, existsSync, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { Worker } from "node:worker_threads";
const MODEL_OUTPUT_PREVIEW_MAX_BYTES = 16_000;
const LOG_READ_CHUNK_BYTES = 64 * 1024;
export const MAX_FILTER_LINE_BYTES = 64 * 1024;
export const FILTER_READ_TIMEOUT_MS = 1000;
function countOutputLines(text) { return String(text || "").replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n").filter((line, i, all) => all.length > 1 || line.length > 0).length; }

function alignUtf8Start(buffer) {
  let offset = 0;
  while (offset < Math.min(3, buffer.length) && (buffer[offset] & 0xc0) === 0x80) offset++;
  return { buffer: buffer.subarray(offset), offset };
}

function completeUtf8End(buffer) {
  if (!buffer.length) return 0;
  let lead = buffer.length - 1;
  while (lead > 0 && (buffer[lead] & 0xc0) === 0x80 && buffer.length - lead <= 3) lead--;
  const byte = buffer[lead];
  const needed = byte >= 0xc2 && byte <= 0xdf ? 2 : byte >= 0xe0 && byte <= 0xef ? 3 : byte >= 0xf0 && byte <= 0xf4 ? 4 : 1;
  return lead + needed > buffer.length ? lead : buffer.length;
}

export function readLogSlice(path, start = 0, maxBytes = MODEL_OUTPUT_PREVIEW_MAX_BYTES) {
  let fd;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    const requestedStart = size < start ? 0 : Math.max(0, start);
    const candidateStart = Math.max(requestedStart, size - maxBytes);
    const buffer = Buffer.alloc(Math.max(0, size - candidateStart));
    let read = 0;
    while (read < buffer.length) {
      const count = readSync(fd, buffer, read, buffer.length - read, candidateStart + read);
      if (!count) break;
      read += count;
    }
    const safeEnd = completeUtf8End(buffer.subarray(0, read));
    const aligned = alignUtf8Start(buffer.subarray(0, safeEnd));
    const snapshotStart = candidateStart + aligned.offset;
    const shownBytes = aligned.buffer.length;
    const omittedBytes = Math.max(0, snapshotStart - requestedStart);
    return {
      text: aligned.buffer.toString("utf8"),
      size,
      outputBytes: size,
      requestedStart,
      snapshotStart,
      snapshotEnd: candidateStart + safeEnd,
      pendingUtf8Bytes: read - safeEnd,
      shownBytes,
      omitted: omittedBytes,
      omittedBytes,
      truncated: omittedBytes > 0,
    };
  } catch (error) {
    throw new Error(`Unable to read shell output log ${path}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  } finally { if (fd !== undefined) try { closeSync(fd); } catch {} }
}

function appendBoundedBuffer(retained, piece, maxBytes) {
  if (piece.length >= maxBytes) return Buffer.from(piece.subarray(piece.length - maxBytes));
  const combined = retained.length ? Buffer.concat([retained, piece]) : piece;
  return combined.length <= maxBytes ? combined : Buffer.from(combined.subarray(combined.length - maxBytes));
}

export function scanFilteredLogSlice(path, pattern, start = 0, maxBytes = MODEL_OUTPUT_PREVIEW_MAX_BYTES, { complete = true } = {}) {
  let regex;
  try { regex = new RegExp(pattern, "i"); }
  catch (error) { throw new Error(`Invalid jobs filter regex: ${error instanceof Error ? error.message : String(error)}`); }

  let fd;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    const requestedStart = size < start ? 0 : Math.max(0, start);
    const previous = Buffer.alloc(1);
    // An advanced cursor can begin inside an oversized line, or follow an ordinary
    // delta read. That suffix cannot establish a whole-line regex match.
    let skipLine = requestedStart > 0 && readSync(fd, previous, 0, 1, requestedStart - 1) === 1 && previous[0] !== 0x0a;
    const chunk = Buffer.alloc(LOG_READ_CHUNK_BYTES);
    let position = requestedStart, lineStart = requestedStart, lineBytes = 0;
    let line = Buffer.alloc(0), retained = Buffer.alloc(0), tail = Buffer.alloc(0);
    let matchedBytes = 0, matchedLines = 0, filterUnscannedBytes = 0;
    const retainMatch = bytes => {
      const text = bytes.toString("utf8");
      if (!regex.test(text)) return;
      const piece = Buffer.from(`${matchedLines ? "\n" : ""}${text}`);
      matchedLines++;
      matchedBytes += piece.length;
      retained = appendBoundedBuffer(retained, piece, maxBytes);
    };
    const consume = (piece, ended) => {
      lineBytes += piece.length;
      if (!skipLine && lineBytes > MAX_FILTER_LINE_BYTES) { skipLine = true; line = Buffer.alloc(0); }
      if (!skipLine && piece.length) line = line.length ? Buffer.concat([line, piece]) : Buffer.from(piece);
      if (!ended) return;
      if (skipLine) filterUnscannedBytes += lineBytes + 1;
      else retainMatch(line);
      line = Buffer.alloc(0); lineBytes = 0; skipLine = false;
    };

    while (position < size) {
      const count = readSync(fd, chunk, 0, Math.min(chunk.length, size - position), position);
      if (!count) break;
      tail = count >= 4 ? Buffer.from(chunk.subarray(count - 4, count)) : Buffer.concat([tail, chunk.subarray(0, count)]).subarray(-4);
      let begin = 0;
      for (let i = 0; i < count; i++) if (chunk[i] === 0x0a) {
        consume(chunk.subarray(begin, i), true);
        lineStart = position + i + 1;
        begin = i + 1;
      }
      consume(chunk.subarray(begin, count), false);
      position += count;
    }
    const pendingUtf8Bytes = tail.length - completeUtf8End(tail);
    let snapshotEnd = position - pendingUtf8Bytes, pendingLineBytes = 0;
    if (skipLine) {
      // Advance through an oversized unfinished line without claiming a nonmatch.
      // The next call detects the same mid-line boundary from the retained log.
      filterUnscannedBytes += Math.max(0, lineBytes - pendingUtf8Bytes);
    } else if (lineBytes && !complete) {
      snapshotEnd = lineStart;
      pendingLineBytes = lineBytes;
    } else if (lineBytes) {
      const safeEnd = completeUtf8End(line);
      if (safeEnd) retainMatch(line.subarray(0, safeEnd));
    }
    const aligned = alignUtf8Start(retained);
    const shownBytes = aligned.buffer.length;
    const matchedOmittedBytes = Math.max(0, matchedBytes - shownBytes);
    return {
      text: aligned.buffer.toString("utf8"),
      size,
      outputBytes: size,
      requestedStart,
      snapshotStart: requestedStart,
      snapshotEnd,
      pendingUtf8Bytes,
      pendingLineBytes,
      filterUnscannedBytes,
      filterLineLimit: MAX_FILTER_LINE_BYTES,
      shownBytes,
      omittedBytes: matchedOmittedBytes + filterUnscannedBytes,
      matchedOmittedBytes,
      matchedBytes,
      truncated: matchedOmittedBytes > 0 || filterUnscannedBytes > 0,
    };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Invalid jobs filter regex:")) throw error;
    throw new Error(`Unable to read shell output log ${path}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  } finally { if (fd !== undefined) try { closeSync(fd); } catch {} }
}

/** Run the whole scan off the host event loop; no cursor belongs to this worker. */
export function readFilteredLogSlice(path, pattern, start = 0, maxBytes = MODEL_OUTPUT_PREVIEW_MAX_BYTES, { complete = true, signal, timeoutMs = FILTER_READ_TIMEOUT_MS } = {}) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const failure = message => new Error(`Filtered Shell read ${message}; cursor unchanged. Captured log: ${path} (available until successful session shutdown).`);
    if (signal?.aborted) { reject(failure("cancelled")); return; }
    if (timeoutMs <= 0) { reject(failure("timed out")); return; }
    let worker, timer, response, error, exited = false;
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener("abort", aborted); };
    const stop = reason => {
      if (exited || error) return;
      error = failure(reason);
      // Settlement waits for exit, including forced termination of a stuck RegExp.
      void worker.terminate().catch(cause => { error = failure(`${reason}; worker termination failed: ${cause.message}`); });
    };
    const aborted = () => stop("cancelled");
    try {
      worker = new Worker(new URL("./shell-filter-worker.mjs", import.meta.url), {
        workerData: { path, pattern, start, maxBytes, complete },
        execArgv: [],
        trackUnmanagedFds: true,
      });
    } catch (cause) { reject(failure(`could not start: ${cause.message}`)); return; }
    worker.once("message", message => { response = message; });
    worker.once("error", cause => stop(`failed: ${cause.message}`));
    worker.once("exit", code => {
      exited = true; cleanup();
      if (error) reject(error);
      else if (response?.error) reject(failure(`failed: ${response.error}`));
      else if (code !== 0 || !response?.view) reject(failure(`worker exited without a result (${code})`));
      else resolve(response.view);
    });
    signal?.addEventListener("abort", aborted, { once: true });
    timer = setTimeout(() => stop(`timed out after ${timeoutMs}ms`), Math.max(0, deadline - Date.now()));
    timer.unref?.();
    if (signal?.aborted) aborted();
  });
}

export function logViewDetails(view) {
  return {
    truncated: view.truncated,
    outputBytes: view.outputBytes,
    shownBytes: view.shownBytes,
    omittedBytes: view.omittedBytes,
    snapshotStart: view.snapshotStart,
    snapshotEnd: view.snapshotEnd,
    pendingUtf8Bytes: view.pendingUtf8Bytes ?? 0,
    ...(Number.isInteger(view.matchedBytes) ? { matchedBytes: view.matchedBytes, matchedOmittedBytes: view.matchedOmittedBytes, pendingLineBytes: view.pendingLineBytes, filterUnscannedBytes: view.filterUnscannedBytes, filterLineLimit: view.filterLineLimit } : {}),
    ...(Number.isInteger(view.requestedLines) ? { requestedLines: view.requestedLines, shownLines: view.shownLines } : {}),
  };
}

export function limitLogViewLines(view, requestedLines) {
  if (!Number.isInteger(requestedLines)) return view;
  const trailingNewline = view.text.endsWith("\n");
  const lines = view.text ? view.text.split("\n") : [];
  if (trailingNewline) lines.pop();
  const selected = lines.slice(-requestedLines);
  const text = `${selected.join("\n")}${trailingNewline && selected.length ? "\n" : ""}`;
  const shownBytes = Buffer.byteLength(text);
  const droppedBytes = view.shownBytes - shownBytes;
  return {
    ...view,
    text,
    shownBytes,
    omittedBytes: view.omittedBytes + droppedBytes,
    ...(Number.isInteger(view.matchedOmittedBytes) ? { matchedOmittedBytes: view.matchedOmittedBytes + droppedBytes } : {}),
    snapshotStart: Number.isInteger(view.matchedBytes) ? view.snapshotStart : view.snapshotStart + droppedBytes,
    truncated: view.truncated || droppedBytes > 0,
    requestedLines,
    shownLines: countOutputLines(text),
  };
}

export function formatLogView(view, path, { delta = false, filter = false, lines } = {}) {
  const pending = view.pendingLineBytes
    ? `[${view.pendingLineBytes} bytes in an unfinished filtered line deferred; cursor remains at byte ${view.snapshotEnd}. Captured bytes remain at ${path}.]\n`
    : view.pendingUtf8Bytes ? `[${view.pendingUtf8Bytes} trailing bytes form an incomplete UTF-8 character; text cursor remains at byte ${view.snapshotEnd}. Captured bytes remain at ${path}.]\n` : "";
  const incomplete = view.filterUnscannedBytes ? `[Filter coverage incomplete: ${view.filterUnscannedBytes} captured bytes were not matched because a line exceeded ${view.filterLineLimit} bytes or began before this cursor. Cursor advanced to byte ${view.snapshotEnd}. Full unfiltered captured log: ${path}.]\n` : "";
  const output = incomplete + pending + (view.text || "(no output)");
  const omittedBytes = filter ? view.matchedOmittedBytes ?? view.omittedBytes : view.omittedBytes;
  if (!omittedBytes) return output;
  const label = Number.isInteger(lines)
    ? `${filter ? "Filtered " : ""}${delta ? "delta " : ""}line-tail preview`.replace(/^./, character => character.toUpperCase())
    : filter ? delta ? "Filtered delta preview" : "Filtered output preview" : delta ? "Delta preview" : "Output preview";
  const totalBytes = filter ? view.matchedBytes : view.outputBytes - view.requestedStart;
  const shown = Number.isInteger(lines) ? `the final ${view.shownLines} lines, ${view.shownBytes}` : `the final ${view.shownBytes}`;
  const omittedKind = filter ? "matching bytes" : "earlier bytes";
  const cursor = delta ? ` Cursor advanced to byte ${view.snapshotEnd}.` : "";
  const exact = filter ? "complete unfiltered captured log" : "captured session log";
  return `[${label}: showing ${shown} of ${totalBytes} bytes; ${omittedBytes} ${omittedKind} omitted.${cursor}\nFull ${exact}: ${path} (available until session shutdown).\nUse read/search or a targeted Bash command on that path before making claims that depend on omitted output.]\n\n${output}`;
}

export function createOutputLineCounter() { return { breaks: 0, pendingCarriageReturn: false, sawNonBreak: false, lastWasBreak: false }; }
export function countOutputChunk(counter, chunk) {
  for (const byte of chunk) {
    if (counter.pendingCarriageReturn) {
      counter.breaks++;
      counter.lastWasBreak = true;
      counter.pendingCarriageReturn = false;
      if (byte === 0x0a) continue;
    }
    if (byte === 0x0d) { counter.pendingCarriageReturn = true; continue; }
    if (byte === 0x0a) { counter.breaks++; counter.lastWasBreak = true; continue; }
    counter.sawNonBreak = true;
    counter.lastWasBreak = false;
  }
}
export function finishOutputLineCount(counter) {
  if (counter.pendingCarriageReturn) { counter.breaks++; counter.lastWasBreak = true; counter.pendingCarriageReturn = false; }
  if (!counter.sawNonBreak && counter.breaks <= 1) return 0;
  return counter.breaks + (counter.lastWasBreak ? 0 : 1);
}
export const LEAN_AUTO_COMPACT_MAX_BYTES = 12_288;

export const LEAN_VERBATIM_MAX_LINES = 45;
export const LEAN_SHORT_GIT_MAX_LINES = 120;

const AUTO_BYPASS_LEAN_RE = /(?:^|[\s;|&`(])(?:node\b[^\n;|&]*--test\b|(?:npm|pnpm|yarn|bun)\s+(?:--filter\s+\S+\s+)?(?:exec\s+|run\s+)?(?:test(?::[A-Za-z0-9_.-]+)?|typecheck|lint(?::[A-Za-z0-9_.-]+)?|biome|eslint|oxlint|stylelint)\b|(?:npx\s+|pnpm\s+exec\s+|yarn\s+|bunx\s+)?(?:tsc|vitest|jest|ruff|mypy|pyright|golangci-lint|biome|eslint|oxlint|stylelint)\b|typecheck\b|go\s+(?:test|build|vet)\b|cargo\s+(?:test|check|build|clippy)\b|(?:uv\s+run\s+|python3?\s+-m\s+)?pytest\b)/;
const RAW_FAILURE_SIGNAL_RE = /\bnot ok\b|✖|\bFAIL(?:ED)?\b|^FAIL\t|\[build failed\]|---\s*FAIL:|WARNING:\s*DATA RACE|\berror\[E\d+\]|Traceback \(most recent call last\)|\.go:\d+:\d+:|ERR_ASSERTION|error TS\d+|AssertionError|\bError:|\bpanic:|\bfatal:/m;
const LEAN_FAILURE_SURVIVED_RE = /\bnot ok\b|✖|\bFAIL(?:ED)?\b|^FAIL\t|\[build failed\]|---\s*FAIL:|WARNING:\s*DATA RACE|\berror\[E\d+\]|Traceback \(most recent call last\)|\.go:\d+:\d+:|ERR_ASSERTION|error TS\d+|AssertionError|\bfailed\b|\bfailing\b|\berror:|\bpanic:|\bfatal:/im;
const LEAN_META_LINE_RE = /^\s*(?:\[lean-ctx:[^\]]*\]|───.*───)\s*$/;
const BOGUS_ZERO_PASSED_RE = /\b0\s+passed\b/i;
const LEAN_SYNTHETIC_ERRORS_RE = /^\s*[1-9]\d*\s+errors?:/im;
const RAW_TEST_SIGNAL_RE = /[✔✖]|\bok\s+\d+|\bnot ok\b|\bFAIL(?:ED)?\b|AssertionError|ERR_ASSERTION|error TS\d+/;
const FAILURE_ANSI_SGR_RE = /\x1b\[[0-9;]*m/g;
const VERBOSE_PASS_NOISE_RE = /(?:^|\n)(?:---\s*PASS:|=== RUN\b|ok\s+\S+)/;
const PASS_NOISE_LINE_RE = /^\s*(?:---\s*PASS:|=== RUN\b|ok\s+\S+)/;
const FAILURE_SUMMARY_LINE_RE = new RegExp(
  [
    String.raw`^FAIL\t`,
    String.raw`\[(?:build|setup) failed\]`,
    String.raw`^\s*---\s*FAIL:`,
    String.raw`^\s*FAIL(?:ED)?(?:\s|:|$)`,
    String.raw`\.go:\d+:\d+:`,
    String.raw`\berror TS\d+\b`,
    String.raw`\berror\[E\d+\]:`,
    String.raw`\bAssertionError\b`,
    String.raw`\bERR_ASSERTION\b`,
    String.raw`\bpanic:`,
    String.raw`WARNING:\s*DATA RACE`,
    String.raw`Traceback \(most recent call last\)`,
    String.raw`^\s*(?:not ok \d+|✖\s|×\s)`,
    String.raw`^\s*E\s+(?:AssertionError|TypeError|ValueError|KeyError|AttributeError|RuntimeError|ImportError|ModuleNotFoundError|SyntaxError|NameError|Exception|assert\b)`,
    String.raw`^(?:fatal|error):\s+\S`,
    String.raw`\b(?:[A-Z][A-Za-z0-9_]*Error|Error):\s+\S`,
    String.raw`\bERR_[A-Z0-9_]+\b`,
  ].join("|"),
);

export function shouldBypassLeanCtxForAuto(command) {
  return AUTO_BYPASS_LEAN_RE.test(String(command ?? ""));
}

export function hasRawFailureSignals(rawText) {
  return RAW_FAILURE_SIGNAL_RE.test(String(rawText ?? ""));
}

export function shouldBuildFailureSummary(rawLogText, { outputBytes = 0, truncated = false } = {}) {
  const text = String(rawLogText ?? "");
  return outputBytes > 2_000 || truncated || VERBOSE_PASS_NOISE_RE.test(text);
}

export function extractFailureSummaryLines(rawLogText, maxLines = 8) {
  const limit = Math.max(1, Math.floor(Number(maxLines) || 8));
  const lines = String(rawLogText ?? "").split(/\r?\n/);
  const seen = new Set();
  const matched = [];
  for (const rawLine of lines) {
    const clean = rawLine.replace(FAILURE_ANSI_SGR_RE, "").trimEnd();
    const trimmed = clean.trim();
    if (!trimmed || PASS_NOISE_LINE_RE.test(clean)) continue;
    if (!FAILURE_SUMMARY_LINE_RE.test(clean)) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    matched.push(clean.length > 240 ? `${clean.slice(0, 237)}...` : clean);
  }
  if (matched.length <= limit) return matched;
  if (limit <= 2) return matched.slice(0, limit);
  const headCount = limit - 2;
  return [...matched.slice(0, headCount), ...matched.slice(-2)];
}

export function readBoundedLogForFailureSummary(path, maxTotalBytes = 4 * 1024 * 1024) {
  let fd;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    if (size <= 0) return "";
    if (size <= maxTotalBytes) {
      const buf = Buffer.alloc(size);
      let off = 0;
      while (off < size) {
        const n = readSync(fd, buf, off, size - off, off);
        if (!n) break;
        off += n;
      }
      return buf.subarray(0, off).toString("utf8");
    }
    const half = Math.floor(maxTotalBytes / 2);
    const head = Buffer.alloc(half);
    let headOff = 0;
    while (headOff < half) {
      const n = readSync(fd, head, headOff, half - headOff, headOff);
      if (!n) break;
      headOff += n;
    }
    const tailStart = Math.max(headOff, size - half);
    const tailLen = size - tailStart;
    const tail = Buffer.alloc(tailLen);
    let tailOff = 0;
    while (tailOff < tailLen) {
      const n = readSync(fd, tail, tailOff, tailLen - tailOff, tailStart + tailOff);
      if (!n) break;
      tailOff += n;
    }
    return `${head.subarray(0, headOff).toString("utf8")}\n${tail.subarray(0, tailOff).toString("utf8")}`;
  } catch {
    return "";
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch {}
  }
}

export function isMangledLeanOutput(leanText, rawText, exitCode = 0) {
  const lean = String(leanText ?? "");
  const raw = String(rawText ?? "");
  if (!raw.trim()) return false;
  const leanContent = lean
    .split(/\r?\n/)
    .filter(line => !LEAN_META_LINE_RE.test(line))
    .join("\n")
    .trim();
  // Structured HTML/XML/SVG and JSON payloads must never have their structure mangled by lean-ctx
  if (isHtmlOrXmlOutput(raw)) {
    const rawHasStructuralBody = /<(?:body|main|script|svg|path|g|rect|circle)\b/i.test(raw);
    const leanHasStructuralBody = /<(?:body|main|script|svg|path|g|rect|circle)\b/i.test(leanContent);
    if (rawHasStructuralBody && !leanHasStructuralBody) return true;
    if (!/<[!?]?[a-z]/i.test(leanContent)) return true;
  }
  if (isValidJsonOutput(raw)) {
    try {
      JSON.parse(leanContent);
    } catch {
      return true;
    }
  }
  const rawFailed = hasRawFailureSignals(raw);
  const leanPreservedFailure = LEAN_FAILURE_SURVIVED_RE.test(leanContent);
  if (rawFailed && !leanPreservedFailure) return true;
  const nonZeroExit = exitCode !== 0 && exitCode !== undefined && exitCode !== null;
  if (nonZeroExit && !leanPreservedFailure && leanContent.length < Math.min(120, raw.length * 0.25)) return true;
  if (exitCode === 0 && LEAN_SYNTHETIC_ERRORS_RE.test(leanContent) && !LEAN_SYNTHETIC_ERRORS_RE.test(raw)) return true;
  if (BOGUS_ZERO_PASSED_RE.test(leanContent) && RAW_TEST_SIGNAL_RE.test(raw)) return true;
  return false;
}

export function countTextLines(text) {
  const s = String(text ?? "");
  if (!s) return 0;
  const stripped = s.endsWith("\n") ? s.slice(0, -1) : s;
  if (!stripped) return 0;
  return stripped.split(/\r?\n/).length;
}

export function isValidJsonOutput(rawText) {
  const trimmed = String(rawText ?? "").trim();
  if (trimmed.length < 2) return false;
  const isObj = trimmed.startsWith("{") && trimmed.endsWith("}");
  const isArr = trimmed.startsWith("[") && trimmed.endsWith("]");
  if (!isObj && !isArr) return false;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

export function isHtmlOrXmlOutput(rawText) {
  const trimmed = String(rawText ?? "").trim();
  if (!trimmed) return false;
  if (/^(?:<!doctype\s+html\b|<html\b|<svg\b|<\?xml\b)/i.test(trimmed)) return true;
  // Also catch HTTP response headers followed by an HTML/XML/SVG body
  if (/^HTTP\/\d(?:\.\d)?\s+\d{3}\b/i.test(trimmed) && /\r?\n\r?\n\s*(?:<!doctype\s+html\b|<html\b|<svg\b|<\?xml\b)/i.test(trimmed)) {
    return true;
  }
  return false;
}

export function isShortGitStatusOrDiff(rawText, lineCount = countTextLines(rawText)) {
  if (lineCount <= 0 || lineCount > LEAN_SHORT_GIT_MAX_LINES) return false;
  const clean = String(rawText ?? "").replace(FAILURE_ANSI_SGR_RE, "");
  const trimmed = clean.trim();
  if (!trimmed) return false;
  // git status (long or short/porcelain/branch)
  if (/^(?:On branch |HEAD detached at |HEAD detached from |Not currently on any branch|## \S)/m.test(trimmed)) {
    return true;
  }
  const lines = trimmed.split(/\r?\n/);
  if (lines.length > 0 && lines.every(l => /^(?:[ MADRCU?!]{2}\s+\S|##\s+\S)/.test(l))) {
    return true;
  }
  // git diff (unified diff or stat)
  if (/^diff --git /m.test(trimmed) || (/^--- [ab]\//m.test(trimmed) && /^\+\+\+ [ab]\//m.test(trimmed) && /^@@ /m.test(trimmed))) {
    return true;
  }
  return false;
}

/**
 * Universal size & structure gate for lean-ctx: never apply lossy filtering to
 * outputs <= 45 lines, valid JSON, HTML/XML/SVG documents, or short git status/diff outputs.
 */
export function shouldPreserveVerbatimOutput(rawText) {
  const text = String(rawText ?? "");
  if (!text.trim()) return false;
  const lines = countTextLines(text);
  if (lines <= LEAN_VERBATIM_MAX_LINES) return true;
  if (isValidJsonOutput(text)) return true;
  if (isHtmlOrXmlOutput(text)) return true;
  if (isShortGitStatusOrDiff(text, lines)) return true;
  return false;
}

/** Count lines elided by lean-ctx relative to raw output (excluding lean-ctx metadata lines). */
export function countLeanElidedLines(leanText, rawText) {
  const rawLines = countTextLines(rawText);
  if (rawLines <= 0) return 0;
  const leanContentLines = String(leanText ?? "")
    .split(/\r?\n/)
    .filter(line => line.length > 0 && !LEAN_META_LINE_RE.test(line))
    .length;
  return Math.max(0, rawLines - leanContentLines);
}

export function readLastNonEmptyLine(path, maxChars = 100) {
  if (typeof path !== "string" || !path) return "";
  try {
    const view = readLogSlice(path, 0, 4096);
    const lines = String(view.text || "").split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const clean = lines[i].replace(FAILURE_ANSI_SGR_RE, "").replace(/\s+/g, " ").trim();
      if (!clean) continue;
      if (clean.length <= maxChars) return clean;
      return `${clean.slice(0, Math.max(1, maxChars - 1))}…`;
    }
    return "";
  } catch {
    return "";
  }
}

const NODE_TAP_SUMMARY_LINE_RE = /^ℹ (?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\s+\d+/;

export function extractNodeTapSummaryLines(rawText, maxLines = 8) {
  const limit = Math.max(1, Math.floor(Number(maxLines) || 8));
  const lines = String(rawText ?? "").split(/\r?\n/);
  const matched = [];
  for (const rawLine of lines) {
    const clean = rawLine.replace(FAILURE_ANSI_SGR_RE, "").trimEnd();
    if (NODE_TAP_SUMMARY_LINE_RE.test(clean)) {
      matched.push(clean);
    }
  }
  return matched.length <= limit ? matched : matched.slice(-limit);
}

export function preserveNodeTapSummary(shownText, rawText, maxLines = 8) {
  const summaryLines = extractNodeTapSummaryLines(rawText, maxLines);
  if (summaryLines.length === 0) return String(shownText ?? "");
  const text = String(shownText ?? "");
  const existing = new Set(
    text
      .split(/\r?\n/)
      .map(line => line.replace(FAILURE_ANSI_SGR_RE, "").trimEnd())
      .filter(Boolean),
  );
  const missing = summaryLines.filter(line => !existing.has(line));
  if (missing.length === 0) return text;
  const block = missing.join("\n");
  if (!text) return `${block}\n`;
  return text.endsWith("\n") ? `${text}${block}\n` : `${text}\n${block}`;
}

export function herdrWorktreeMissingNodeModulesHint(cwd, outputText) {
  if (typeof cwd !== "string" || !cwd) return "";
  const normalized = cwd.replace(/\\/g, "/");
  const match = /^(.*?\/\.herdr\/worktrees\/[^/]+\/[^/]+)(?:\/|$)/.exec(normalized);
  if (!match && !normalized.includes("/.herdr/worktrees/")) return "";
  if (!String(outputText ?? "").includes("ERR_MODULE_NOT_FOUND")) return "";
  if (existsSync(join(cwd, "node_modules"))) return "";
  if (match?.[1] && existsSync(join(match[1], "node_modules"))) return "";
  return "\n[Hint: Herdr worktree has no node_modules — symlink parent checkout's node_modules (and rm -f node_modules before git commit)]";
}

const VERIFY_SEGMENT_ENV_PREFIX_RE = /^(?:(?:env\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)+)/;
const VERIFY_TIMEOUT_PREFIX_RE = /^timeout\s+(?:-\S+\s+)*\d+[smhd]?\s+/;

function tokenizeVerificationArgs(raw) {
  const tokens = [];
  let cur = "";
  let quote = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < raw.length) {
        cur += raw[++i];
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) { tokens.push(cur); cur = ""; }
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);
  // Strip trailing shell redirections like `2>&1`, `>/dev/null`, `1>>out.log`
  const clean = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (/^(?:[012]?>>?|&>|>&)\S*$/.test(tok)) {
      if (/^(?:[012]?>>?|&>)$/.test(tok) && i + 1 < tokens.length) i++;
      continue;
    }
    if (/^\d+>&\d+$/.test(tok)) continue;
    clean.push(tok);
  }
  return clean;
}

function normalizeTargetToken(tok) {
  let t = String(tok ?? "").trim();
  if (!t) return "";
  // Normalize redundant `./` on plain file paths while preserving Go `./pkg/...` semantics
  if (t.startsWith("./") && !t.includes("...") && !/^--?/.test(t) && /\.[A-Za-z0-9]+(?:::|$)/.test(t)) {
    t = t.slice(2);
  }
  t = t.replace(/\/{2,}/g, "/");
  return t;
}

function formatCmdFamilyWithScope(base, filters, targets) {
  const parts = [base];
  if (filters.length > 0) parts.push(...filters);
  if (targets.length > 0) parts.push(...targets);
  const joined = parts.join(" ");
  if (joined.length <= 140) return joined;
  // Deterministic compact suffix for very long multi-file commands while preserving distinctness
  let hash = 2166136261;
  for (let i = 0; i < joined.length; i++) {
    hash ^= joined.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return `${joined.slice(0, 126)}…#${hash.toString(16).padStart(8, "0")}`;
}

function extractScopedArgs(tokens, opts = {}) {
  const {
    valueFilters = new Set(),
    boolFilters = new Set(),
    skipValueFlags = new Set(),
    skipSubcommands = new Set(),
    keepDoubleDash = false,
    sortPositionals = false,
  } = opts;
  const filters = [];
  const positionals = [];
  let sawDoubleDash = false;
  const passthrough = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) continue;
    if (tok === "--") {
      sawDoubleDash = true;
      continue;
    }
    if (sawDoubleDash) {
      if (keepDoubleDash) {
        // Inside `--` passthrough (npm test -- ..., cargo test -- ...), keep filters and targets, skip pure noise flags
        if (/^--(?:nocapture|show-output|verbose|quiet|color(?:=\S+)?|no-warnings)$/.test(tok) || tok === "-v" || tok === "-q") {
          continue;
        }
        const eqIdx = tok.indexOf("=");
        if (tok.startsWith("-") && eqIdx > 0) {
          const flag = tok.slice(0, eqIdx);
          const val = tok.slice(eqIdx + 1);
          if (valueFilters.has(flag)) { passthrough.push(`${flag}=${val}`); continue; }
        }
        if (tok.startsWith("-") && valueFilters.has(tok) && i + 1 < tokens.length) {
          passthrough.push(`${tok}=${tokens[++i]}`);
          continue;
        }
        if (tok.startsWith("-") && boolFilters.has(tok)) {
          passthrough.push(tok);
          continue;
        }
        if (!tok.startsWith("-")) {
          passthrough.push(normalizeTargetToken(tok));
        }
      } else {
        passthrough.push(normalizeTargetToken(tok));
      }
      continue;
    }
    if (positionals.length === 0 && filters.length === 0 && skipSubcommands.has(tok)) {
      continue;
    }
    if (tok.startsWith("-")) {
      const eqIdx = tok.indexOf("=");
      if (eqIdx > 0) {
        const flag = tok.slice(0, eqIdx);
        const val = tok.slice(eqIdx + 1);
        if (valueFilters.has(flag)) {
          filters.push(`${flag}=${val}`);
        }
        continue;
      }
      if (valueFilters.has(tok)) {
        const val = i + 1 < tokens.length ? tokens[++i] : "";
        if (val) filters.push(`${tok}=${val}`);
        continue;
      }
      if (boolFilters.has(tok)) {
        filters.push(tok);
        continue;
      }
      if (skipValueFlags.has(tok)) {
        if (i + 1 < tokens.length) i++;
        continue;
      }
      continue;
    }
    positionals.push(normalizeTargetToken(tok));
  }

  const orderedPos = sortPositionals ? [...positionals].sort() : positionals;
  const outTargets = [...orderedPos];
  if (passthrough.length > 0) {
    if (keepDoubleDash) outTargets.push("--", ...passthrough);
    else outTargets.push(...passthrough);
  }
  return { filters, targets: outTargets };
}

function normalizeSingleVerificationSegment(segment) {
  let s = String(segment ?? "").trim();
  if (!s) return null;
  if (hasUnquotedChainOperator(s)) return null;
  s = s.replace(VERIFY_SEGMENT_ENV_PREFIX_RE, "").replace(VERIFY_TIMEOUT_PREFIX_RE, "").trim();
  if (!s) return null;

  const tokens = tokenizeVerificationArgs(s);
  if (tokens.length === 0) return null;

  // node ... --test ...
  if (/^node(?:\s|$)/.test(s) && /(?:^|\s)--test(?:\s|$)/.test(s)) {
    const rest = tokens.slice(1).filter((t) => t !== "--test");
    const { filters, targets } = extractScopedArgs(rest, {
      valueFilters: new Set(["--test-name-pattern", "--test-skip-pattern"]),
      boolFilters: new Set(["--test-only"]),
      skipValueFlags: new Set([
        "--test-reporter", "--test-reporter-destination", "--test-concurrency", "--test-timeout",
        "--import", "--loader", "-r", "--require", "--conditions", "-C", "--env-file",
        "--max-old-space-size", "--inspect", "--inspect-brk",
      ]),
      sortPositionals: true,
    });
    return formatCmdFamilyWithScope("node --test", filters, targets);
  }
  // npm / pnpm / yarn / bun [--prefix X | --filter X] [run|exec] (test[:sub] | typecheck | lint[:sub])
  const pkgMatch = /^(npm|pnpm|yarn|bun)\s+(?:(--prefix|--filter|-C)\s+(\S+)\s+)?(?:(?:run|exec)\s+)?(test(?::[A-Za-z0-9_.:-]+)?|typecheck(?::[A-Za-z0-9_.:-]+)?|lint(?::[A-Za-z0-9_.:-]+)?|vitest|jest|tsc|biome|eslint)(?:\s+(.*))?$/.exec(s);
  if (pkgMatch) {
    const pm = pkgMatch[1];
    const scopeFlag = pkgMatch[2];
    const scopeVal = pkgMatch[3];
    const script = pkgMatch[4];
    const base = scopeFlag && scopeVal ? `${pm} ${scopeFlag} ${scopeVal} ${script}` : `${pm} ${script}`;
    const tailStr = pkgMatch[5]?.trim() ?? "";
    if (!tailStr) return base;
    const rest = tokenizeVerificationArgs(tailStr);
    const { filters, targets } = extractScopedArgs(rest, {
      valueFilters: new Set(["--test-name-pattern", "--test-skip-pattern", "-t", "--testNamePattern", "-k", "--grep", "-g", "--filter", "--project", "-p"]),
      boolFilters: new Set(["--test-only"]),
      skipValueFlags: new Set(["--reporter", "--reporters", "--concurrency", "--timeout"]),
      keepDoubleDash: true,
    });
    return formatCmdFamilyWithScope(base, filters, targets);
  }
  // vitest / jest / tsc / biome / eslint (optionally via npx / pnpm exec / yarn / bunx)
  const binMatch = /^(?:(?:npx|bunx|pnpm\s+exec|yarn)\s+)?(?:\S*\/)?(vitest|jest|tsc|biome|eslint)(?:\s+(.*))?$/.exec(s);
  if (binMatch) {
    const bin = binMatch[1];
    const tailStr = binMatch[2]?.trim() ?? "";
    if (!tailStr) return bin;
    const rest = tokenizeVerificationArgs(tailStr);
    const { filters, targets } = extractScopedArgs(rest, {
      valueFilters: new Set(["-t", "--testNamePattern", "--test-name-pattern", "--project", "-p", "-c", "--config", "--grep"]),
      skipValueFlags: new Set(["--reporter", "--reporters", "--maxWorkers", "-w", "--pool"]),
      skipSubcommands: new Set(bin === "vitest" ? ["run"] : []),
      keepDoubleDash: true,
      sortPositionals: bin === "vitest" || bin === "jest",
    });
    return formatCmdFamilyWithScope(bin, filters, targets);
  }
  // pytest / python -m pytest / uv run pytest
  const pytestMatch = /^(?:(?:uv\s+run|poetry\s+run)\s+)?(?:python3?\s+-m\s+)?(?:\S*\/)?pytest(?:\s+(.*))?$/.exec(s);
  if (pytestMatch) {
    const tailStr = pytestMatch[1]?.trim() ?? "";
    if (!tailStr) return "pytest";
    const rest = tokenizeVerificationArgs(tailStr);
    const { filters, targets } = extractScopedArgs(rest, {
      valueFilters: new Set(["-k", "-m", "--deselect", "--ignore"]),
      skipValueFlags: new Set(["--tb", "--maxfail", "--color", "-r", "--durations", "-o", "--rootdir", "-c", "--basetemp", "-n"]),
      sortPositionals: true,
    });
    return formatCmdFamilyWithScope("pytest", filters, targets);
  }
  // ruff
  const ruffMatch = /^(?:(?:uv\s+run|poetry\s+run)\s+)?(?:\S*\/)?ruff(?:\s+(.*))?$/.exec(s);
  if (ruffMatch) {
    const tailStr = ruffMatch[1]?.trim() ?? "";
    if (!tailStr) return "ruff";
    const rest = tokenizeVerificationArgs(tailStr);
    const { filters, targets } = extractScopedArgs(rest, {
      valueFilters: new Set(["--select", "--ignore", "--config"]),
      skipValueFlags: new Set(["--output-format", "--cache-dir"]),
    });
    return formatCmdFamilyWithScope("ruff", filters, targets);
  }
  // cargo test / check / clippy
  const cargoMatch = /^cargo\s+(test|check|clippy)(?:\s+(.*))?$/.exec(s);
  if (cargoMatch) {
    const base = `cargo ${cargoMatch[1]}`;
    const tailStr = cargoMatch[2]?.trim() ?? "";
    if (!tailStr) return base;
    const rest = tokenizeVerificationArgs(tailStr);
    const { filters, targets } = extractScopedArgs(rest, {
      valueFilters: new Set(["-p", "--package", "--bin", "--test", "--example", "--bench", "--features", "--target"]),
      boolFilters: new Set(["--lib", "--bins", "--tests", "--workspace", "--all-targets", "--all-features", "--no-default-features"]),
      skipValueFlags: new Set(["--color", "-j", "--jobs", "--message-format", "--manifest-path", "--target-dir"]),
      keepDoubleDash: true,
    });
    return formatCmdFamilyWithScope(base, filters, targets);
  }
  // go test / vet
  const goMatch = /^go\s+(test|vet)(?:\s+(.*))?$/.exec(s);
  if (goMatch) {
    const base = `go ${goMatch[1]}`;
    const tailStr = goMatch[2]?.trim() ?? "";
    if (!tailStr) return base;
    const rest = tokenizeVerificationArgs(tailStr);
    const { filters, targets } = extractScopedArgs(rest, {
      valueFilters: new Set(["-run", "-skip", "-bench", "-tags"]),
      skipValueFlags: new Set(["-count", "-timeout", "-p", "-parallel", "-coverprofile", "-covermode", "-cpu", "-benchtime", "-memprofile", "-cpuprofile"]),
      sortPositionals: true,
    });
    return formatCmdFamilyWithScope(base, filters, targets);
  }

  return null;
}

export function canonicalizeCommandCwd(cwd) {
  const raw = typeof cwd === "string" && cwd.trim() ? cwd.trim() : process.cwd();
  try {
    return realpathSync(raw);
  } catch {
    return resolve(raw);
  }
}

function hasUnquotedChainOperator(command) {
  let quote = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      i++;
      continue;
    }
    if (ch === ";") return true;
    if (ch === "&" && command[i + 1] === "&") return true;
    if (ch === "|" && command[i + 1] === "|") return true;
  }
  return false;
}

function splitUnquotedAndChain(command) {
  const segments = [];
  let quote = null;
  let start = 0;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      i++;
      continue;
    }
    if (ch === "&" && command[i + 1] === "&") {
      const seg = command.slice(start, i).trim();
      if (seg) segments.push(seg);
      start = i + 2;
      i++;
    }
  }
  const tail = command.slice(start).trim();
  if (tail) segments.push(tail);
  return segments;
}

/**
 * Normalize verification commands (test, typecheck, lint, build checks) + canonical cwd
 * into a stable (cmdFamily, canonicalCwd) key. Returns null for ordinary shell commands.
 */
export function normalizeVerificationCommand(command, cwd) {
  const raw = String(command ?? "").trim();
  if (!raw) return null;
  const canonicalCwd = canonicalizeCommandCwd(cwd);

  // Split unquoted `&&` chains BEFORE single-segment normalization so chained commands
  // like `vitest ... && npm run typecheck && npm run typecheck:tsc` never get merged/sorted together.
  const andSegments = splitUnquotedAndChain(raw);
  if (andSegments.length > 1) {
    const families = [];
    for (const seg of andSegments) {
      const fam = normalizeSingleVerificationSegment(seg);
      if (fam) families.push(fam);
    }
    if (families.length > 0 && families.length === andSegments.length) {
      return { cmdFamily: families.join(" && "), canonicalCwd };
    }
    return null;
  }

  const single = normalizeSingleVerificationSegment(raw);
  if (single) return { cmdFamily: single, canonicalCwd };
  return null;
}

const FAILURE_KEY_NOISE_RE = /^(?:failing tests:|tests?\s+failed|\d+\s+failed|\d+\s+tests?\s+failed|test\s+suites?:|summary:?)/i;

function cleanFailureKey(raw) {
  const trimmed = String(raw ?? "")
    .replace(FAILURE_ANSI_SGR_RE, "")
    .replace(/\s+\(\d+(?:\.\d+)?\s*m?s\)\s*$/, "")
    .replace(/\s+\d+(?:\.\d+)?(?:ms|s)\b\s*$/, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!trimmed || trimmed.length < 2) return "";
  if (FAILURE_KEY_NOISE_RE.test(trimmed)) return "";
  return trimmed.length > 120 ? `${trimmed.slice(0, 117)}...` : trimmed;
}

/**
 * Extract stable, deduplicated failure keys from test/typecheck/lint command output.
 */
export function extractVerificationFailureKeys(outputText, exitCode = 0) {
  const text = String(outputText ?? "").replace(FAILURE_ANSI_SGR_RE, "");
  const lines = text.split(/\r?\n/);
  const keys = [];
  const seen = new Set();
  const openSuites = [];
  const add = (candidate) => {
    const k = cleanFailureKey(candidate);
    if (!k || seen.has(k) || keys.length >= 50) return;
    seen.add(k);
    keys.push(k);
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    let m;
    const indent = rawLine.length - rawLine.trimStart().length;
    // Track node:test spec reporter `▶ Suite` & TAP `# Subtest: Suite` so enclosing failing describe suites are not double-counted alongside leaf `it` failures.
    if ((m = /^▶\s+(.+)$/.exec(line))) {
      const suiteName = cleanFailureKey(m[1]);
      if (suiteName) {
        while (openSuites.length > 0 && openSuites[openSuites.length - 1].indent >= indent) openSuites.pop();
        openSuites.push({ name: suiteName, indent, hasChildFailure: false });
      }
      continue;
    }
    if ((m = /^#\s*Subtest:\s*(.+)$/.exec(line))) {
      const suiteName = cleanFailureKey(m[1]);
      if (suiteName) {
        while (openSuites.length > 0 && openSuites[openSuites.length - 1].indent >= indent) openSuites.pop();
        openSuites.push({ name: suiteName, indent, hasChildFailure: false });
      }
      continue;
    }
    // Node TAP: `not ok 4 - Idle reaper`
    if ((m = /^not ok\s+\d+\s*-\s*(.+)$/.exec(line))) {
      const key = cleanFailureKey(m[1]);
      const matchingSuiteIdx = openSuites.findLastIndex((s) => s.name === key && s.indent <= indent);
      if (matchingSuiteIdx >= 0 && openSuites[matchingSuiteIdx].hasChildFailure) {
        openSuites.splice(matchingSuiteIdx);
        continue;
      }
      for (const s of openSuites) {
        if (s.indent < indent) s.hasChildFailure = true;
      }
      add(m[1]);
      continue;
    }
    // Node --test spec reporter: `✖ HostedCart unmount (12.3ms)`
    if ((m = /^[✖×✕]\s+(.+)$/.exec(line))) {
      const key = cleanFailureKey(m[1]);
      const matchingSuiteIdx = openSuites.findLastIndex((s) => s.name === key && s.indent <= indent);
      if (matchingSuiteIdx >= 0 && openSuites[matchingSuiteIdx].hasChildFailure) {
        openSuites.splice(matchingSuiteIdx);
        continue;
      }
      for (const s of openSuites) {
        if (s.indent < indent) s.hasChildFailure = true;
      }
      add(m[1]);
      continue;
    }
    // Go test: `--- FAIL: TestOrder (0.01s)`
    if ((m = /^---\s*FAIL:\s*(\S+)/.exec(line))) {
      add(m[1]);
      continue;
    }
    // Pytest: `FAILED tests/test_a.py::test_x - AssertionError: ...`
    if ((m = /^FAILED\s+([^\s]+)(?:\s+-\s+.*)?$/.exec(line))) {
      add(m[1]);
      continue;
    }
    // Vitest / Jest: `FAIL src/Cart.test.tsx` or `FAIL\tpkg/mod`
    if ((m = /^FAIL(?:\t|\s+)([^\s(][^\n]*?)$/.exec(line))) {
      add(m[1]);
      continue;
    }
    // Cargo test: `test foo::bar ... FAILED`
    if ((m = /^test\s+(\S+)\s+\.\.\.\s+FAILED$/.exec(line))) {
      add(m[1]);
      continue;
    }
    // TypeScript tsc: `src/a.ts(12,5): error TS2322: ...` or `src/a.ts:12:5 - error TS2322: ...`
    if ((m = /^([^\s(]+\.[cm]?tsx?)\((\d+),\d+\):\s+error\s+(TS\d+):/.exec(line))) {
      add(`${m[3]} @ ${m[1]}:${m[2]}`);
      continue;
    }
    if ((m = /^([^\s:]+\.[cm]?tsx?):(\d+):\d+\s*-\s*error\s+(TS\d+):/.exec(line))) {
      add(`${m[3]} @ ${m[1]}:${m[2]}`);
      continue;
    }
    // Cargo check/rustc: `error[E0308]: mismatched types`
    if ((m = /^error\[(E\d+)\]:\s*(.+)$/.exec(line))) {
      add(`${m[1]}: ${m[2]}`);
      continue;
    }
    // Ruff / ESLint / Biome: `src/a.py:12:5: F401 ...`
    if ((m = /^([^\s:]+\.[A-Za-z0-9]+):(\d+):\d+[:\s]+(?:error\b|([A-Z]\d{3,4})\b)(.*)$/.exec(line))) {
      const code = m[3] ? ` ${m[3]}` : "";
      add(`${m[1]}:${m[2]}${code}`);
      continue;
    }
  }

  const nonZero = typeof exitCode === "number" && exitCode !== 0;
  if (keys.length === 0 && nonZero) {
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (/^(?:AssertionError|TypeError|SyntaxError|ReferenceError|RangeError|Error|ERR_[A-Z0-9_]+):/.test(line)) {
        add(line);
        if (keys.length >= 3) break;
      }
    }
    if (keys.length === 0) add(`exit:${exitCode}`);
  }
  return keys;
}

function formatQuotedSample(names, maxCount = 2) {
  const shown = names.slice(0, maxCount).map((n) => `"${n.length > 48 ? `${n.slice(0, 45)}...` : n}"`);
  const more = names.length > maxCount ? ` +${names.length - maxCount}` : "";
  return `${shown.join(", ")}${more}`;
}

function formatPersistentSample(entries, maxCount = 2) {
  const shown = entries.slice(0, maxCount).map((e) => {
    const shortName = e.key.length > 44 ? `${e.key.slice(0, 41)}...` : e.key;
    return `"${shortName}" failed ${e.failCount}/${e.totalRuns} runs`;
  });
  const more = entries.length > maxCount ? ` +${entries.length - maxCount}` : "";
  return `${shown.join(", ")}${more}`;
}

/**
 * Format a crisp 1–2 line `[Δ vs tool:K (<cmdFamily>): ...]` state-transition header.
 * Returns "" when green -> green with 0 failures (zero noise).
 * @param {{ prevFrameId: string; cmdFamily: string; resolved?: string[]; newFailures?: string[]; persistent?: Array<{ key: string; failCount: number; totalRuns: number }> }} params
 */
export function formatCommandFamilyDeltaHeader({ prevFrameId, cmdFamily, resolved = [], newFailures = [], persistent = [] }) {
  if (!prevFrameId || !cmdFamily) return "";
  if (resolved.length === 0 && newFailures.length === 0 && persistent.length === 0) {
    return "";
  }
  if (resolved.length > 0 && newFailures.length === 0 && persistent.length === 0) {
    return `[Δ vs ${prevFrameId} (${cmdFamily}): ✅ all ${resolved.length} prior failure${resolved.length === 1 ? "" : "s"} resolved]`;
  }
  const parts = [];
  if (resolved.length > 0) {
    parts.push(`✅ ${resolved.length} resolved`);
  }
  if (newFailures.length > 0) {
    parts.push(`❌ ${newFailures.length} new (${formatQuotedSample(newFailures, 2)})`);
  }
  if (persistent.length > 0) {
    parts.push(`⚠ ${persistent.length} persistent (${formatPersistentSample(persistent, 2)})`);
  }
  return `[Δ vs ${prevFrameId} (${cmdFamily}): ${parts.join(" · ")}]`;
}
