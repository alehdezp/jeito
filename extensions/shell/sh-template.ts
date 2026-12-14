// Tagged POSIX shell template `sh\`...\``, anonymous `0o400` temp files `sh.file(x)`,
// direct fd-0 stdin streaming `sh({ stdin })\`...\``, and compact `-96%` `ShResult`.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redactSecretsText } from "./secret-redactor.ts";

const SH_RAW_BRAND = Symbol("jeito.sh.raw.v1");
const SH_FILE_BRAND = Symbol("jeito.sh.file.v1");

const MAX_TOJSON_STDOUT_CHARS = 16_384;
const PRIMARY_ARRAY_KEYS = ["rows", "matches", "items", "hits", "results", "callers", "commits", "elements", "data"] as const;
const KNOWN_TSV_HEADER_COLS = new Set([
  "path", "file", "filePath", "target", "url", "id",
  "line", "startLine", "col", "column",
  "symbol", "name", "kind", "type", "status", "slug", "level", "severity", "code", "score", "count", "size",
  "text", "lineText", "snippet", "match", "content", "message", "description", "body", "summary", "preview", "raw",
  "index", "value", "mtime", "ext",
]);

export interface ShRawToken {
  readonly [SH_RAW_BRAND]: true;
  readonly fragment: string;
}

export interface ShFileToken {
  readonly [SH_FILE_BRAND]: true;
  readonly content: string | Buffer | Uint8Array | Record<string, unknown> | unknown[];
  readonly ext?: string;
}

export type ShInterpolation =
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly (string | number | boolean)[]
  | ShRawToken
  | ShFileToken;

export interface ShOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdin?: string | Buffer | Uint8Array | Record<string, unknown> | unknown[];
  timeoutMs?: number;
  signal?: AbortSignal;
  shell?: string;
  id?: string;
  outPath?: string;
  redactSecrets?: boolean;
  throwOnError?: boolean;
  onComplete?: (result: ShResult) => void | Promise<void>;
}

export interface ShResultData {
  id: string;
  exitCode: number;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  command: string;
  outPath?: string;
}

/** POSIX single-quote a scalar value safely for `/bin/bash` / `/bin/sh` / remote `ssh`. */
export function posixQuote(value: string): string {
  if (typeof value !== "string") {
    throw new TypeError(`posixQuote expects a string, received ${typeof value}`);
  }
  if (value.includes("\0")) {
    throw new RangeError("NUL byte (\\0) is not allowed in shell argument");
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function isShRawToken(value: unknown): value is ShRawToken {
  return Boolean(value && typeof value === "object" && (value as Record<symbol, unknown>)[SH_RAW_BRAND] === true);
}

export function isShFileToken(value: unknown): value is ShFileToken {
  return Boolean(value && typeof value === "object" && (value as Record<symbol, unknown>)[SH_FILE_BRAND] === true);
}

/** Explicitly opt into raw (unquoted) shell fragment splicing inside `sh\`...\``. */
export function shRaw(fragment: string): ShRawToken {
  if (typeof fragment !== "string") {
    throw new TypeError("sh.raw(fragment) requires a string");
  }
  if (fragment.includes("\0")) {
    throw new RangeError("NUL byte (\\0) is not allowed in sh.raw()");
  }
  return Object.freeze({ [SH_RAW_BRAND]: true as const, fragment });
}

/**
 * Create an anonymous `0o400` temp file substituted as a POSIX-quoted path
 * and automatically unlinked in `finally` once the command completes.
 */
export function shFile(
  content: string | Buffer | Uint8Array | Record<string, unknown> | unknown[],
  opts?: { ext?: string },
): ShFileToken {
  if (content === null || content === undefined) {
    throw new TypeError("sh.file(content) requires a string, Buffer, Uint8Array, or JSON-serializable object");
  }
  const ext = opts?.ext ? String(opts.ext).replace(/[^A-Za-z0-9._-]/g, "") : undefined;
  return Object.freeze({ [SH_FILE_BRAND]: true as const, content, ext });
}

interface TempFileCleanup {
  dir: string;
  filePath: string;
}

function materializeShTempFile(token: ShFileToken): TempFileCleanup {
  const dir = mkdtempSync(join(tmpdir(), "jeito-shf-"));
  chmodSync(dir, 0o700);
  const suffix = token.ext ? (token.ext.startsWith(".") ? token.ext : `.${token.ext}`) : ".tmp";
  const filePath = join(dir, `f-${randomBytes(4).toString("hex")}${suffix}`);
  let payload: string | Buffer | Uint8Array;
  if (typeof token.content === "string" || Buffer.isBuffer(token.content) || token.content instanceof Uint8Array) {
    payload = token.content;
  } else {
    payload = JSON.stringify(token.content, null, 2);
  }
  writeFileSync(filePath, payload, { mode: 0o600 });
  chmodSync(filePath, 0o400);
  return { dir, filePath };
}

function cleanupTempFiles(files: TempFileCleanup[]): void {
  for (const item of files) {
    try {
      // Make writable before unlink on platforms that enforce readonly unlink guards
      chmodSync(item.filePath, 0o600);
    } catch {}
    try {
      rmSync(item.dir, { recursive: true, force: true });
    } catch {}
  }
}

export interface RenderedTemplate {
  command: string;
  tempFiles: TempFileCleanup[];
}

/** Render a tagged template into a safely POSIX-quoted shell command string. */
export function renderShTemplate(strings: TemplateStringsArray, values: readonly unknown[]): RenderedTemplate {
  if (!Array.isArray(strings) || !("raw" in strings)) {
    throw new TypeError("sh must be invoked as a tagged template `sh\\`...\\`` or curried `sh(opts)\\`...\\``");
  }
  const tempFiles: TempFileCleanup[] = [];
  try {
    let command = "";
    for (let i = 0; i < strings.length; i++) {
      command += strings[i]!;
      if (i >= values.length) continue;
      const val = values[i];
      if (val === null || val === undefined) {
        command += "''";
      } else if (typeof val === "string") {
        command += posixQuote(val);
      } else if (typeof val === "number" || typeof val === "boolean") {
        command += posixQuote(String(val));
      } else if (isShRawToken(val)) {
        command += val.fragment;
      } else if (isShFileToken(val)) {
        const created = materializeShTempFile(val);
        tempFiles.push(created);
        command += posixQuote(created.filePath);
      } else if (Array.isArray(val)) {
        const quotedWords: string[] = [];
        for (const item of val) {
          if (typeof item === "string" || typeof item === "number" || typeof item === "boolean") {
            quotedWords.push(posixQuote(String(item)));
          } else {
            throw new TypeError(
              `Unsafe array element (${typeof item}) in sh\`...\`: array interpolations only accept string/number/boolean`,
            );
          }
        }
        command += quotedWords.join(" ");
      } else {
        throw new TypeError(
          `Unsafe interpolation (${typeof val}) in sh\`...\`: pass a string, number, string[], sh.file(content), or explicit sh.raw(fragment)`,
        );
      }
    }
    return { command, tempFiles };
  } catch (err) {
    cleanupTempFiles(tempFiles);
    throw err;
  }
}

function unescapeTsvField(field: string): string {
  return field.replace(/\\([tnr\\])/g, (_, ch: string) => {
    if (ch === "t") return "\t";
    if (ch === "n") return "\n";
    if (ch === "r") return "\r";
    return "\\";
  });
}

function isLikelyTsvHeaderRow(first: readonly string[], second: readonly string[]): boolean {
  if (first.length < 2 || second.length !== first.length) return false;
  if (new Set(first).size !== first.length) return false;
  return first.every((cell) => KNOWN_TSV_HEADER_COLS.has(cell) || /^c\d+$/.test(cell));
}

function parseRowsFromStdout(stdout: string): Record<string, unknown>[] {
  const lineTrimmed = stdout.replace(/^(?:[\r\n]+)|(?:[\r\n]+)$/g, "");
  if (!lineTrimmed) return [];
  const trimmed = stdout.trim();

  // 1. Try standard JSON parse
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.map((item, idx) =>
          item && typeof item === "object" && !Array.isArray(item)
            ? (item as Record<string, unknown>)
            : { index: idx, value: item },
        );
      }
      if (parsed && typeof parsed === "object") {
        const rec = parsed as Record<string, unknown>;
        for (const key of PRIMARY_ARRAY_KEYS) {
          const candidate = rec[key];
          if (Array.isArray(candidate) && candidate.every((x) => x && typeof x === "object" && !Array.isArray(x))) {
            return candidate as Record<string, unknown>[];
          }
        }
        // Check nested `.items` (e.g. `{ callers: { items: [...] } }`)
        for (const key of ["callers", "imports", "docs"] as const) {
          const nested = rec[key];
          if (nested && typeof nested === "object" && Array.isArray((nested as any).items)) {
            return (nested as any).items as Record<string, unknown>[];
          }
        }
        // Dominant object-array fallback
        let best: Record<string, unknown>[] | null = null;
        for (const val of Object.values(rec)) {
          if (
            Array.isArray(val) &&
            val.length > 0 &&
            val.every((x) => x && typeof x === "object" && !Array.isArray(x)) &&
            (!best || val.length > best.length)
          ) {
            best = val as Record<string, unknown>[];
          }
        }
        if (best) return best;
        return [rec];
      }
    } catch {
      // Fall through to NDJSON parse
    }
  }

  // 2. Try NDJSON (one JSON object per line)
  const ndjsonLines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (ndjsonLines.length > 0 && ndjsonLines[0]!.trim().startsWith("{")) {
    const ndjsonRows: Record<string, unknown>[] = [];
    let allJson = true;
    for (const line of ndjsonLines) {
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj === "object" && !Array.isArray(obj)) {
          ndjsonRows.push(obj as Record<string, unknown>);
        } else {
          allJson = false;
          break;
        }
      } catch {
        allJson = false;
        break;
      }
    }
    if (allJson && ndjsonRows.length > 0) return ndjsonRows;
  }

  // 3. Try TSV (tab-delimited lines; preserve leading `\t` for empty first cells)
  const tsvLines = lineTrimmed.split(/\r?\n/).filter((l) => l.length > 0);
  if (tsvLines.length > 0 && tsvLines[0]!.includes("\t")) {
    const splitLines = tsvLines.map((l) => l.split("\t").map(unescapeTsvField));
    const first = splitLines[0]!;
    const looksLikeHeader =
      splitLines.length >= 2 &&
      isLikelyTsvHeaderRow(first, splitLines[1]!);
    if (looksLikeHeader) {
      const headers = first;
      return splitLines.slice(1).map((cols) => {
        const row: Record<string, unknown> = {};
        for (let i = 0; i < headers.length; i++) {
          row[headers[i]!] = cols[i] ?? "";
        }
        return row;
      });
    }
    return splitLines.map((cols) => {
      const row: Record<string, unknown> = {};
      for (let i = 0; i < cols.length; i++) {
        row[`c${i + 1}`] = cols[i] ?? "";
      }
      return row;
    });
  }

  return [];
}

/**
 * Compact raw-stdout shell result with `.json<T>()`, `.lines()`, `.rows`, `.text()`,
 * and `-96%` lean `toJSON()` (`{ id, exitCode, stdout }` — zero `SHELL_OUTPUT_SCHEMA` bloat).
 */
export class ShResult {
  readonly id: string;
  readonly exitCode: number;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly output: string;
  readonly durationMs: number;
  readonly command: string;
  readonly outPath?: string;
  private cachedRows?: Record<string, unknown>[];

  constructor(data: ShResultData) {
    this.id = data.id;
    this.exitCode = data.exitCode;
    this.signal = data.signal;
    this.stdout = data.stdout;
    this.stderr = data.stderr;
    this.output = this.stdout && this.stderr ? `${this.stdout}\n${this.stderr}` : (this.stdout || this.stderr);
    this.durationMs = data.durationMs;
    this.command = data.command;
    this.outPath = data.outPath;
  }

  get ok(): boolean {
    return this.exitCode === 0 && this.signal === null;
  }

  text(): string {
    return this.stdout;
  }

  lines(): string[] {
    if (!this.stdout) return [];
    const normalized = this.stdout.endsWith("\r\n")
      ? this.stdout.slice(0, -2)
      : this.stdout.endsWith("\n")
        ? this.stdout.slice(0, -1)
        : this.stdout;
    if (normalized.length === 0) return [];
    return normalized.split(/\r?\n/);
  }

  json<T = unknown>(): T {
    const trimmed = this.stdout.trim();
    const stderrTrimmed = this.stderr.trim();
    const stderrNote = stderrTrimmed
      ? ` — stderr: ${JSON.stringify(stderrTrimmed.length > 200 ? `${stderrTrimmed.slice(0, 200)}...` : stderrTrimmed)}`
      : "";
    if (!trimmed) {
      throw new SyntaxError(`ShResult(${this.id}).json(): stdout is empty (exitCode=${this.exitCode})${stderrNote}`);
    }
    try {
      return JSON.parse(trimmed) as T;
    } catch (firstErr) {
      // Support NDJSON streams (e.g. `jq -c`) transparently
      const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0);
      if (lines.length > 1) {
        try {
          return lines.map((l) => JSON.parse(l)) as unknown as T;
        } catch {}
      }
      const preview = trimmed.length > 120 ? `${trimmed.slice(0, 120)}...` : trimmed;
      throw new SyntaxError(
        `ShResult(${this.id}).json(): invalid JSON (${firstErr instanceof Error ? firstErr.message : String(firstErr)}) — preview: ${JSON.stringify(preview)}${stderrNote}`,
      );
    }
  }

  get rows(): Record<string, unknown>[] {
    if (!this.cachedRows) {
      this.cachedRows = parseRowsFromStdout(this.stdout);
    }
    return this.cachedRows;
  }

  /** Ultra-lean JSON serialization (`{ id, exitCode, stdout }`, plus `stderr` only if non-empty). */
  toJSON(): Record<string, unknown> {
    const out: Record<string, unknown> = {
      id: this.id,
      exitCode: this.exitCode,
    };
    if (this.stdout.length > MAX_TOJSON_STDOUT_CHARS) {
      out.stdout = `${this.stdout.slice(0, MAX_TOJSON_STDOUT_CHARS)}\n... [truncated ${this.stdout.length - MAX_TOJSON_STDOUT_CHARS} chars]`;
      if (this.outPath) out.path = this.outPath;
    } else {
      out.stdout = this.stdout;
    }
    if (this.stderr.length > 0) {
      out.stderr =
        this.stderr.length > MAX_TOJSON_STDOUT_CHARS
          ? `${this.stderr.slice(0, MAX_TOJSON_STDOUT_CHARS)}\n... [truncated ${this.stderr.length - MAX_TOJSON_STDOUT_CHARS} chars]`
          : this.stderr;
    }
    out.output =
      this.output.length > MAX_TOJSON_STDOUT_CHARS
        ? `${this.output.slice(0, MAX_TOJSON_STDOUT_CHARS)}\n... [truncated ${this.output.length - MAX_TOJSON_STDOUT_CHARS} chars]`
        : this.output;
    return out;
  }
}

export class ShCommandError extends Error {
  readonly result: ShResult;
  constructor(result: ShResult) {
    const detail = result.stderr.trim() || result.stdout.trim() || `signal ${result.signal ?? "unknown"}`;
    super(`sh(${result.id}) failed with exitCode=${result.exitCode}: ${detail.slice(0, 300)}`);
    this.name = "ShCommandError";
    this.result = result;
  }
}

/** Awaitable shell process supporting both `await sh\`...\`` and `await sh\`...\`.json()`. */
export class ShPromise implements PromiseLike<ShResult> {
  private readonly inner: Promise<ShResult>;

  constructor(inner: Promise<ShResult>) {
    this.inner = inner;
  }

  then<TResult1 = ShResult, TResult2 = never>(
    onfulfilled?: ((value: ShResult) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return this.inner.then(onfulfilled, onrejected);
  }

  catch<TResult = never>(
    onrejected?: ((reason: unknown) => TResult | PromiseLike<TResult>) | null,
  ): Promise<ShResult | TResult> {
    return this.inner.catch(onrejected);
  }

  finally(onfinally?: (() => void) | null): Promise<ShResult> {
    return this.inner.finally(onfinally);
  }

  async text(): Promise<string> {
    return (await this.inner).text();
  }

  async lines(): Promise<string[]> {
    return (await this.inner).lines();
  }

  async json<T = unknown>(): Promise<T> {
    return (await this.inner).json<T>();
  }

  async rows(): Promise<Record<string, unknown>[]> {
    return (await this.inner).rows;
  }
}

let globalShSeq = 0;

function serializeStdin(stdin: ShOptions["stdin"]): Buffer | undefined {
  if (stdin === undefined) return undefined;
  if (typeof stdin === "string") return Buffer.from(stdin, "utf8");
  if (Buffer.isBuffer(stdin)) return stdin;
  if (stdin instanceof Uint8Array) return Buffer.from(stdin.buffer, stdin.byteOffset, stdin.byteLength);
  return Buffer.from(JSON.stringify(stdin), "utf8");
}

async function executeRenderedCommand(
  command: string,
  tempFiles: TempFileCleanup[],
  opts: ShOptions,
): Promise<ShResult> {
  const startedAt = performance.now();
  const id = opts.id || `sh-${++globalShSeq}`;
  const shellBin = opts.shell || "/bin/bash";
  const cwd = opts.cwd || process.cwd();
  const env: NodeJS.ProcessEnv = opts.env ? { ...process.env, ...opts.env } : { ...process.env };

  try {
    const stdinBuf = serializeStdin(opts.stdin);
    if (opts.signal?.aborted) {
      throw new Error(`sh(${id}) aborted`);
    }

    const execOut = await new Promise<{ exitCode: number; signal: NodeJS.Signals | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const useProcessGroup = process.platform !== "win32";
        const proc = spawn(shellBin, ["-c", command], {
          cwd,
          env,
          detached: useProcessGroup,
          stdio: [stdinBuf !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
        });

        const outChunks: Buffer[] = [];
        const errChunks: Buffer[] = [];
        let settled = false;
        let abortError: Error | null = null;
        let timer: NodeJS.Timeout | undefined;
        let forceRejectTimer: NodeJS.Timeout | undefined;

        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          if (forceRejectTimer) clearTimeout(forceRejectTimer);
          if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
          fn();
        };

        const killProcGroup = () => {
          if (proc.pid && useProcessGroup) {
            try {
              process.kill(-proc.pid, "SIGKILL");
              return;
            } catch {
              // Fall back to direct child kill when process group is already gone
            }
          }
          try {
            proc.kill("SIGKILL");
          } catch {}
        };

        const triggerKillAndAwaitClose = (err: Error) => {
          if (abortError || settled) return;
          abortError = err;
          if (timer) {
            clearTimeout(timer);
            timer = undefined;
          }
          killProcGroup();
          try {
            proc.stdin?.destroy();
          } catch {}
          // Safety net if child close event is somehow delayed
          forceRejectTimer = setTimeout(() => {
            killProcGroup();
            finish(() => reject(err));
          }, 1500);
          forceRejectTimer.unref?.();
        };

        const onAbort = () => {
          triggerKillAndAwaitClose(new Error(`sh(${id}) aborted`));
        };

        if (opts.signal) {
          if (opts.signal.aborted) {
            onAbort();
          } else {
            opts.signal.addEventListener("abort", onAbort, { once: true });
          }
        }

        if (opts.timeoutMs && opts.timeoutMs > 0) {
          timer = setTimeout(() => {
            triggerKillAndAwaitClose(new Error(`sh(${id}) timed out after ${opts.timeoutMs}ms`));
          }, opts.timeoutMs);
          timer.unref?.();
        }

        proc.stdout?.on("data", (chunk: Buffer) => outChunks.push(chunk));
        proc.stderr?.on("data", (chunk: Buffer) => errChunks.push(chunk));

        proc.on("error", (err) => {
          finish(() => reject(abortError ?? err));
        });

        proc.on("close", (code, signal) => {
          if (abortError) {
            killProcGroup();
            finish(() => reject(abortError!));
            return;
          }
          finish(() => {
            resolve({
              exitCode: typeof code === "number" ? code : signal ? 128 : 1,
              signal,
              stdout: Buffer.concat(outChunks).toString("utf8"),
              stderr: Buffer.concat(errChunks).toString("utf8"),
            });
          });
        });

        if (stdinBuf !== undefined && proc.stdin) {
          proc.stdin.on("error", () => {
            // Ignore EPIPE when downstream command closes stdin early (e.g. `head -n 1`)
          });
          proc.stdin.end(stdinBuf);
        }
      },
    );

    const shouldRedact = opts.redactSecrets !== false;
    const stdout = shouldRedact ? redactSecretsText(execOut.stdout) : execOut.stdout;
    const stderr = shouldRedact ? redactSecretsText(execOut.stderr) : execOut.stderr;

    const result = new ShResult({
      id,
      exitCode: execOut.exitCode,
      signal: execOut.signal,
      stdout,
      stderr,
      durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
      command,
      outPath: opts.outPath,
    });

    if (opts.onComplete) {
      try {
        await opts.onComplete(result);
      } catch {}
    }

    if (opts.throwOnError && !result.ok) {
      throw new ShCommandError(result);
    }

    return result;
  } finally {
    cleanupTempFiles(tempFiles);
  }
}

export type ShTaggedFn = (strings: TemplateStringsArray, ...values: ShInterpolation[]) => ShPromise;

export interface ShFn extends ShTaggedFn {
  (opts: ShOptions): ShTaggedFn;
  raw: typeof shRaw;
  file: typeof shFile;
  quote: typeof posixQuote;
  json: <T = unknown>(first: TemplateStringsArray | string, ...values: ShInterpolation[]) => Promise<T>;
}

function isTemplateStringsArray(arg: unknown): arg is TemplateStringsArray {
  return Array.isArray(arg) && "raw" in arg && Array.isArray((arg as any).raw);
}

/** Create a bound `sh` tagged template helper with default options (cwd, env, callbacks). */
export function createSh(defaults: ShOptions = {}): ShFn {
  const runTemplate = (strings: TemplateStringsArray, values: ShInterpolation[], callOpts: ShOptions): ShPromise => {
    const merged: ShOptions = {
      ...defaults,
      ...callOpts,
      env: defaults.env || callOpts.env ? { ...defaults.env, ...callOpts.env } : undefined,
    };
    const { command, tempFiles } = renderShTemplate(strings, values);
    return new ShPromise(executeRenderedCommand(command, tempFiles, merged));
  };

  function shImpl(first: TemplateStringsArray | ShOptions, ...values: ShInterpolation[]): ShPromise | ShTaggedFn {
    if (isTemplateStringsArray(first)) {
      return runTemplate(first, values, {});
    }
    if (first && typeof first === "object" && !Array.isArray(first)) {
      const boundOpts = first;
      return (strings: TemplateStringsArray, ...tplValues: ShInterpolation[]) =>
        runTemplate(strings, tplValues, boundOpts);
    }
    throw new TypeError(
      "Direct string invocation `sh(\"...\")` is rejected to prevent raw shell injection; use tagged template `sh\\`...\\`` or `sh(opts)\\`...\\`` (with explicit `sh.raw(...)` if intentional).",
    );
  }

  const fn = shImpl as ShFn;
  fn.raw = shRaw;
  fn.file = shFile;
  fn.quote = posixQuote;
  fn.json = async <T = unknown>(first: TemplateStringsArray | string, ...values: ShInterpolation[]): Promise<T> => {
    if (isTemplateStringsArray(first)) {
      return await runTemplate(first, values, {}).json<T>();
    }
    if (typeof first === "string") {
      return await runTemplate(["", ""] as unknown as TemplateStringsArray, [shRaw(first)], {}).json<T>();
    }
    throw new TypeError("sh.json expects a command string or tagged template `sh.json\\`...\\``");
  };
  return fn;
}

/** Default tagged shell helper: `await sh\`...\`` or `await sh({ cwd, stdin, env })\`...\``. */
export const sh: ShFn = createSh();
