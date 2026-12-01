import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Refuses tool calls whose arguments mention a configured URL fragment or word.
 *
 * Why one hook instead of three: `tool_call` fires for every tool the model calls,
 * including `bash` (so `curl`, `wget`, `python`, anything), `edit`/`write`, the web
 * tools, and calls nested inside a codemode script (`parentToolCallId` is set on
 * those). Blocking here covers the command surface, the edit surface and the web
 * surface from a single list, and it does so before the call runs — so a blocked
 * destination is never contacted and never written into a file.
 *
 * What this is not: an operating-system boundary. It governs calls made through Pi.
 * A `curl` typed into a terminal, a cron job, or a program outside Pi is unaffected.
 *
 * Matching is deliberately plain: each list entry is a case-insensitive substring of
 * the call's arguments. Only the ENTRY is normalised — `http://`, `https://` and a
 * leading `www.` are stripped from it — because a schemed URL already contains its bare
 * entry as a substring. So the entry `remoterocketship.com/terms` covers
 * `https://www.remoterocketship.com/terms/`, `http://remoterocketship.com/terms`, and
 * the same string inside a shell command or a file being written.
 *
 * Cost, measured on this machine: the arguments are serialised once, lowercased once,
 * then searched once per entry — ~0.05 µs for an ordinary command and ~1.2 ms for a
 * 1.1 MB edit payload, of which the substring search is ~1 ms. Two rejected alternatives,
 * both measured: rewriting the call text to strip its scheme and `www.` cost ~8% more on
 * a large payload for no gain, and a case-insensitive RegExp over the untouched text cost
 * 2.3 ms, twice as slow. Plain `includes` on lowercased text is kept because it is the
 * fastest correct option here.
 *
 * Because entries are substrings, an entry is a broad rule, not an exact one. Entries
 * shorter than MIN_ENTRY_LENGTH are ignored: a one- or two-character entry would match
 * nearly every call and stop the session from doing anything.
 */
export const MIN_ENTRY_LENGTH = 3;

/** Default list location, resolved the same way websift resolves its own config. */
export function agentDir(): string {
  return (
    process.env.PI_CODING_AGENT_DIR ||
    (process.env.XDG_CONFIG_HOME ? join(process.env.XDG_CONFIG_HOME, "pi") : join(homedir(), ".pi"))
  );
}

export function blocklistPath(): string {
  return join(agentDir(), "blocklist.txt");
}

export interface Blocklist {
  /** Entries that will be enforced. */
  entries: string[];
  /** 1-based source line of each entry, aligned with `entries`. */
  lines: number[];
  /** Entries rejected for being too short to be safe. */
  ignored: string[];
  /** Set when the file exists but could not be read or parsed. */
  error?: string;
}

/**
 * Normalises a list ENTRY so one rule matches every way its destination is written.
 * Deliberately not a URL parser: an entry may be a bare word, which has no URL to parse.
 * Applied to entries only. The call's arguments are lowercased but never rewritten —
 * stripping there would add a pass over the whole payload and change no outcome.
 */
export function normalizeEntry(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/https?:\/\//g, "")
    .replace(/\bwww\./g, "");
}

/** Splits list text into entries. `#` starts a comment; blank lines are dropped. */
export function parseBlocklist(text: string): Blocklist {
  const entries: string[] = [];
  const lines: number[] = [];
  const ignored: string[] = [];
  let lineNumber = 0;
  for (const line of text.split(/\r?\n/)) {
    lineNumber += 1;
    const stripped = line.trim();
    // Comment only at line start: a URL fragment like `page#anchor` must survive.
    if (!stripped || stripped.startsWith("#")) continue;
    const normalized = normalizeEntry(stripped);
    if (normalized.length < MIN_ENTRY_LENGTH) {
      ignored.push(stripped);
      continue;
    }
    // A repeated entry keeps its first position, so a report names a stable line.
    if (entries.includes(normalized)) continue;
    entries.push(normalized);
    lines.push(lineNumber);
  }
  return { entries, lines, ignored };
}

/** First entry matching the haystack, or undefined. Ordered by list position. */
export function findBlockedEntry(haystack: string, entries: readonly string[]): string | undefined {
  return entries.find((entry) => haystack.includes(entry));
}

/**
 * Serialises one tool call's arguments into the text entries are matched against.
 * Lowercased only: a schemed URL contains its bare entry as a substring, so removing the
 * scheme here would scan the whole payload again to change nothing.
 */
export function buildHaystack(input: unknown): string {
  let raw: string;
  try {
    raw = JSON.stringify(input ?? {});
  } catch {
    raw = String(input ?? "");
  }
  return raw.toLowerCase();
}

interface Cache {
  mtimeMs: number | undefined;
  value: Blocklist;
}

/**
 * How often the list's mtime may be re-checked, in milliseconds.
 *
 * This exists because the mtime check is the hot path, not the matching: `statSync`
 * measures ~1.06 µs on this machine, about 33x the entire lowercase-and-search work
 * (~0.032 µs), and it would otherwise run on every tool call. Throttling it leaves a
 * clock read and a comparison. The only cost is that editing the list takes up to this
 * long to apply, which is imperceptible against a human editing a config file.
 */
export const RELOAD_INTERVAL_MS = 200;
let reloadIntervalMs = RELOAD_INTERVAL_MS;

/** Test seam, following websift's `__setDestinationLookupForTest`. Pass 0 to re-check always. */
export function __setReloadIntervalForTest(ms: number | undefined): void {
  reloadIntervalMs = ms ?? RELOAD_INTERVAL_MS;
}

export default function blocklist(pi: ExtensionAPI) {
  let cache: Cache | undefined;
  let lastCheck = Number.NEGATIVE_INFINITY;
  let surfacedError: string | undefined;
  let warnedIgnored = false;
  let reportedBlock = false;

  const load = (): Blocklist => {
    const now = Date.now();
    if (cache !== undefined && now - lastCheck < reloadIntervalMs) return cache.value;
    lastCheck = now;
    const path = blocklistPath();
    let mtimeMs: number | undefined;
    try {
      mtimeMs = statSync(path).mtimeMs;
    } catch {
      mtimeMs = undefined;
    }
    if (cache !== undefined && cache.mtimeMs === mtimeMs) return cache.value;
    let value: Blocklist;
    if (mtimeMs === undefined) {
      value = { entries: [], lines: [], ignored: [] };
    } else {
      try {
        value = parseBlocklist(readFileSync(path, "utf8"));
      } catch (error) {
        value = {
          entries: [],
          lines: [],
          ignored: [],
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
    cache = { mtimeMs, value };
    return value;
  };

  pi.on("tool_call", (event, ctx) => {
    // Fails open on purpose. Pi blocks a tool call when its `tool_call` handler throws,
    // so a bug or an unreadable list here would stop every call in the session. A policy
    // guard should not be able to brick the harness; the fault is surfaced instead.
    try {
      const list = load();
      if (list.error) {
        if (surfacedError !== list.error) {
          surfacedError = list.error;
          ctx.ui?.notify?.(`blocklist: cannot read ${blocklistPath()}: ${list.error}`, "error");
        }
        return;
      }
      if (list.ignored.length && !warnedIgnored) {
        warnedIgnored = true;
        ctx.ui?.notify?.(
          `blocklist: ignored ${list.ignored.length} entry/entries shorter than ${MIN_ENTRY_LENGTH} characters: ${list.ignored.join(", ")}`,
          "warning",
        );
      }
      if (!list.entries.length) return;

      const hit = findBlockedEntry(buildHaystack(event.input), list.entries);
      if (!hit) return;

      // Name the deciding rule and its line, so the fix is a jump, not a search.
      const line = list.lines[list.entries.indexOf(hit)];
      const path = blocklistPath();
      const rule = line === undefined ? path : `${path}:${line}`;
      if (!reportedBlock) {
        reportedBlock = true;
        ctx.ui?.notify?.(`blocklist: blocked ${event.toolName} on "${hit}" (${rule})`, "warning");
      }
      return {
        block: true,
        reason: `blocklist: rule "${hit}" (${rule}) blocks every tool. Remove or adjust that line if this call is legitimate.`,
      };
    } catch {
      return;
    }
  });
}
