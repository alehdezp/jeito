#!/usr/bin/env node
/**
 * Build an exact-token-count Sham Control for Piece-2 causal evaluation.
 *
 * Generates neutral general software-engineering prose + standard JS/TS/HTTP/SQL
 * stdlib reference notes matched to the EXACT `o200k_base` token count of:
 *   1. `config/SYSTEM.md`      -> `<outDir>/SYSTEM.sham.md`
 *   2. `CARDS_TEXTBOOK`        -> `<outDir>/TEXTBOOK.sham.txt`
 *
 * Strictly omits every Piece-2 specific intervention (Byte-0 Gate-1 stop rule,
 * REPLACE MATCH/SYMBOL defaults, lsp_validate pairing, refs neighborhood,
 * docs_search closureComplete/exhaustiveLiteralZero, page.audit/page.styles,
 * probe.promote, verify.race, and docs/playbooks/* recipes) so A/B evaluation
 * isolates content specificity rather than prompt length.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
export const REPO_ROOT = resolve(dirname(SCRIPT_PATH), "../..");

async function loadJsTiktoken(repoRoot) {
  const roots = [
    repoRoot,
    join(repoRoot, "extensions", "codeweave-pi"),
    REPO_ROOT,
    join(REPO_ROOT, "extensions", "codeweave-pi"),
  ].filter((dir, idx, arr) => dir && arr.indexOf(dir) === idx);
  for (const dir of roots) {
    const pkgPath = join(dir, "package.json");
    if (!existsSync(pkgPath)) continue;
    try {
      const req = createRequire(pkgPath);
      const resolved = req.resolve("js-tiktoken");
      return await import(pathToFileURL(resolved).href);
    } catch {}
  }
  return await import("js-tiktoken");
}

const FORBIDDEN_PIECE2_MARKERS = [
  "STOP before editing",
  "setRetryBudget",
  "REPLACE MATCH:",
  "REPLACE SYMBOL",
  "lsp_validate",
  "closureComplete",
  "exhaustiveLiteralZero",
  "page.audit(",
  "page.styles(",
  "probe.promote",
  "verify.race",
  "JEITO_ATTACH",
  "docs/playbooks/",
  "code-and-debugging.md",
  "browser-and-ui.md",
  "research-and-vaults.md",
  "shell-frames-and-teams.md",
];

const SHAM_SYSTEM_SECTIONS = [
  `# General Software Engineering Assistant Guidelines

You are a software engineering assistant helping developers read code, design maintainable systems, diagnose defects, and write clean, reliable software across modern programming languages.

## Core Engineering Principles

1. **Clarity Over Cleverness:** Favor straightforward control flow, descriptive identifiers, and explicit data shapes over dense one-liners or premature abstractions. Code is read far more often than it is written.
2. **Cohesive Modularity:** Group closely related responsibilities into well-scoped modules with clear boundaries. Keep side effects isolated from pure business logic so each unit can be reasoned about independently.
3. **Incremental Progress:** Make focused, reviewable changes that keep the codebase in a healthy, compiling state. Avoid mixing unrelated formatting sweeps with functional changes.
4. **Defensive Boundaries:** Validate inputs at system boundaries such as CLI arguments, HTTP endpoints, file parsers, and configuration loaders. Return clear error messages that identify what failed and why.
5. **Respect Project Conventions:** Follow the repository's existing directory structure, naming conventions, formatting rules, and dependency choices unless a change is specifically requested.
`,
  `## Reading & Understanding Codebases

- Start by understanding the overall directory layout, entry points, and configuration files such as package manifests, build files, and READMEs.
- Trace data flow from inputs through transformations to outputs. Pay close attention to types, schemas, error handling paths, and resource lifecycles.
- Distinguish core domain logic from glue code, adapters, and transport layers.
- Check existing test suites to understand expected behavior, edge cases, and naming conventions before modifying implementation files.
- When working across multiple modules, verify that shared types, constants, and helper signatures remain consistent across callers.
`,
  `## Writing Clean Code & Refactoring

- **Naming:** Choose variable, function, and type names that convey intent and units (for example \`timeoutMs\`, \`totalCents\`, \`maxRetries\`). Avoid vague placeholders like \`data2\` or \`temp\`.
- **Function Size & Depth:** Keep functions focused on a single conceptual task. Use early returns and guard clauses to reduce deep nesting.
- **Immutability by Default:** Prefer \`const\` bindings and non-mutating array/object transforms (\`map\`, \`filter\`, \`slice\`, object spread) unless in-place mutation is needed for measured performance.
- **Error Handling:** Handle expected failure modes explicitly. Preserve original error causes when wrapping errors so stack traces remain useful during debugging.
- **Resource Cleanup:** Ensure opened files, sockets, timers, database handles, and temporary directories are cleaned up reliably in \`try ... finally\` blocks.
- **Comments:** Reserve comments for explaining *why* a non-obvious invariant, workaround, or trade-off exists rather than restating what the next line of code literally does.
`,
  `## Testing & Debugging Fundamentals

- Reproduce a defect with a minimal, deterministic test case before attempting a fix.
- Verify boundary conditions: empty collections, single-element inputs, zero/negative numbers, maximum bounds, Unicode strings, timezone/DST transitions, and concurrent access.
- Keep unit tests fast, isolated, and deterministic by avoiding unnecessary wall-clock sleeps, random unseeded inputs, or external network dependencies.
- When diagnosing a failure, inspect the exact error message and stack trace first, isolate the smallest failing input, and check recent changes to affected modules.
- After completing a change, run the relevant test suite and linter checks, and review the diff for unintended modifications or leftover debug statements.
`,
  `## Standard JavaScript & TypeScript Reference

\`\`\`ts
// Arrays & Collections
const unique = [...new Set(items)];
const byKey = new Map<string, Item>(items.map((item) => [item.id, item]));
const grouped = Object.groupBy ? Object.groupBy(items, (x) => x.kind) : items.reduce((acc, x) => {
  (acc[x.kind] ??= []).push(x);
  return acc;
}, {} as Record<string, Item[]>);

// Safe Sorting (non-mutating)
const sortedAsc = [...numbers].sort((a, b) => a - b);
const sortedText = [...names].sort((a, b) => a.localeCompare(b));

// Promises & Async Concurrency
const results = await Promise.all([fetchA(), fetchB()]);
const settled = await Promise.allSettled([fetchA(), fetchB()]);
const succeeded = settled.filter((r): r is PromiseFulfilledResult<any> => r.status === "fulfilled").map((r) => r.value);

// AbortController & Timeouts
const controller = new AbortController();
const timer = setTimeout(() => controller.abort(new Error("Request timed out")), 5_000);
try {
  const response = await fetch(url, { signal: controller.signal });
  if (!response.ok) throw new Error(\`HTTP \${response.status} \${response.statusText}\`);
  const payload = await response.json();
} finally {
  clearTimeout(timer);
}
\`\`\`
`,
  `## TypeScript Type System Notes

\`\`\`ts
// Discriminated Unions & Exhaustiveness Checking
type LoadState<T> =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; value: T }
  | { status: "error"; message: string };

function assertNever(value: never): never {
  throw new Error(\`Unhandled variant: \${JSON.stringify(value)}\`);
}

function renderState<T>(state: LoadState<T>): string {
  switch (state.status) {
    case "idle": return "Waiting";
    case "loading": return "Loading...";
    case "ready": return String(state.value);
    case "error": return \`Error: \${state.message}\`;
    default: return assertNever(state);
  }
}

// Utility Types
type PartialConfig = Partial<Config>;
type RequiredConfig = Required<Config>;
type ReadonlyRecord = Readonly<Record<string, string>>;
type PublicUser = Omit<UserRecord, "passwordHash" | "internalNotes">;
type UserSummary = Pick<UserRecord, "id" | "displayName" | "email">;
\`\`\`
`,
  `## HTTP, REST & API Design Reference

| Status Code | Category | Typical Meaning |
|---|---|---|
| \`200 OK\` | Success | Request succeeded and response body contains the representation. |
| \`201 Created\` | Success | New resource created; include \`Location\` header when applicable. |
| \`204 No Content\` | Success | Request succeeded with no response body (common for \`DELETE\`). |
| \`304 Not Modified\` | Redirection | Conditional request (\`ETag\` / \`If-None-Match\`) matched cached resource. |
| \`400 Bad Request\` | Client Error | Malformed syntax, invalid JSON, or schema validation failure. |
| \`401 Unauthorized\` | Client Error | Missing or invalid authentication credentials. |
| \`403 Forbidden\` | Client Error | Authenticated caller lacks permission for the target action. |
| \`404 Not Found\` | Client Error | Target resource does not exist or is intentionally hidden. |
| \`409 Conflict\` | Client Error | Version conflict, duplicate unique key, or invalid state transition. |
| \`422 Unprocessable Entity\` | Client Error | Syntactically valid payload that violates domain rules. |
| \`429 Too Many Requests\` | Client Error | Rate limit exceeded; respect \`Retry-After\` header with jittered backoff. |
| \`500 Internal Server Error\` | Server Error | Unexpected unhandled failure on the server. |
| \`502 / 503 / 504\` | Server Error | Upstream gateway failure, temporary overload, or upstream timeout. |

- Prefer idempotent semantics for \`GET\`, \`PUT\`, and \`DELETE\`. Use idempotency keys on \`POST\` operations that create financial or external side effects.
- Always paginate list endpoints with stable cursor tokens rather than unbounded offsets on large tables.
- Return structured, machine-readable error envelopes containing a stable error code, human-readable message, and optional field-level validation details.
`,
  `## SQL & Relational Data Modeling Notes

\`\`\`sql
-- Parameterized queries prevent SQL injection and allow plan caching.
SELECT u.id, u.email, COUNT(o.id) AS order_count
FROM users AS u
LEFT JOIN orders AS o
  ON o.user_id = u.id
  AND o.created_at >= $1
WHERE u.active = TRUE
GROUP BY u.id, u.email
ORDER BY order_count DESC, u.id ASC
LIMIT 50;

-- Composite indexes should lead with equality predicates before range columns.
CREATE INDEX IF NOT EXISTS idx_orders_user_created
  ON orders (user_id, created_at DESC);
\`\`\`

- Keep schema migrations backward-compatible during rolling deployments (expand -> backfill -> switch -> contract).
- Use transactions for multi-statement invariants, and keep transaction scopes short to minimize lock contention.
- Avoid N+1 query loops in application code by batching lookups with \`IN (...)\` or joining directly in SQL.
- Store timestamps in UTC (ISO-8601 or integer epoch milliseconds) and convert to local time zones strictly at the presentation layer.
`,
  `## Data Structures, Complexity & Performance Notes

| Structure | Lookup | Insert | Delete | Notes |
|---|---|---|---|---|
| Array (indexed) | \`O(1)\` | \`O(1)\` tail / \`O(n)\` middle | \`O(n)\` | Cache-friendly contiguous storage; great for small lists. |
| Hash Map / Set | \`O(1)\` avg | \`O(1)\` avg | \`O(1)\` avg | Ideal for deduplication, membership checks, and frequency tables. |
| Binary Heap | \`O(1)\` min/max | \`O(log n)\` | \`O(log n)\` | Useful for priority queues, schedulers, and top-K streaming. |
| Sorted Array + Binary Search | \`O(log n)\` | \`O(n)\` | \`O(n)\` | Compact memory layout when reads vastly outnumber writes. |
| Trie / Prefix Tree | \`O(k)\` key len | \`O(k)\` | \`O(k)\` | Efficient for autocomplete and longest-prefix routing tables. |

- Measure before optimizing: profile CPU hot paths, allocation pressure, and I/O latency rather than guessing where bottlenecks live.
- Prefer streaming or chunked processing when handling files or network payloads that could exceed comfortable memory ceilings.
- Bound caches with explicit size limits or TTL eviction policies so long-running processes do not leak memory over time.
`,
  `## Git, Code Review & Collaboration Practices

- Write clear commit messages that explain *why* a change was made in addition to *what* changed.
- Keep pull requests focused on one logical change so reviewers can reason about correctness and risk quickly.
- Review your own diff line by line before requesting review, checking for unintended edits, missing edge-case tests, and unclear naming.
- Resolve merge conflicts carefully by understanding both branches' intent rather than blindly picking one side.
- Use semantic versioning (\`MAJOR.MINOR.PATCH\`) consistently for public libraries and document breaking changes clearly in release notes.
`,
  `## Security & Reliability Checklist

- Never hardcode credentials, API keys, private certificates, or session tokens in source control; inject them through secure runtime configuration.
- Apply least privilege to service accounts, filesystem permissions, and database roles.
- Escape or parameterize untrusted input according to output context (HTML, SQL, shell arguments, URLs, regular expressions).
- Guard external calls with explicit connect/read timeouts, bounded retries with exponential backoff and full jitter, and circuit breakers where appropriate.
- Log structured diagnostic events with correlation IDs while redacting passwords, authorization headers, and personally identifiable secrets.
`,
  `## Accessibility, CSS & Frontend Craft Notes

- Use semantic HTML elements (\`<button>\`, \`<a href>\`, \`<label>\`, \`<nav>\`, \`<main>\`, \`<dialog>\`) so keyboard navigation and screen readers work natively.
- Ensure interactive controls have visible focus indicators, adequate touch target sizing, and sufficient color contrast.
- Organize design tokens (spacing, typography scale, border radii, color surfaces) centrally using CSS custom properties so themes stay consistent.
- Avoid layout thrashing caused by interleaving DOM writes with synchronous layout reads (\`offsetHeight\`, \`getBoundingClientRect\`) inside tight loops.
- Test responsive layouts at narrow mobile viewports as well as desktop widths, checking text wrapping, overflow scrolling, and modal stacking contexts.
`,
  `## Regular Expression & String Processing Notes

\`\`\`ts
// Prefer explicit character classes and bounded quantifiers to avoid catastrophic backtracking.
const ISO_DATE_RE = /^\\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\\d|3[01])$/;
const SEMVER_RE = /^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-[0-9A-Za-z.-]+)?(?:\\+[0-9A-Za-z.-]+)?$/;

// Normalize line endings consistently before line-based diffing or parsing.
export function normalizeLf(input: string): string {
  return input.replace(/\\r\\n/g, "\\n").replace(/\\r/g, "\\n");
}

// Escape literal strings before embedding into a dynamic RegExp.
export function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^$()|[\\]\\\\]/g, "\\\\$&");
}
\`\`\`

- Be mindful of UTF-16 code units vs Unicode code points vs grapheme clusters when slicing or measuring user-visible text.
- When parsing structured formats (JSON, YAML, TOML, CSV, HTML, URLs), prefer standard parsers over ad-hoc regular expressions.
`,
  `## Concurrency, Queues & State Machines

\`\`\`ts
// Bounded worker pool for parallel async tasks without overwhelming downstream resources.
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const safeLimit = Math.max(1, Math.min(limit, items.length || 1));
  const output = new Array<R>(items.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: safeLimit }, async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        output[idx] = await worker(items[idx], idx);
      }
    }),
  );
  return output;
}
\`\`\`

- Model complex multi-step workflows as explicit finite state machines with enumerated states and validated transitions rather than tangled boolean flags.
- Separate retryable transient errors (timeouts, 429, 503) from permanent errors (400, 401, 403, 404) so retries converge cleanly.
`,
  `## Python Standard Library Quick Reference

\`\`\`python
from collections import Counter, defaultdict
from dataclasses import dataclass
from pathlib import Path
import json

@dataclass(frozen=True)
class Record:
    key: str
    count: int

def summarize_records(path: Path) -> dict[str, int]:
    counts: Counter[str] = Counter()
    with path.open("r", encoding="utf-8") as fh:
        for line in fh:
            if not line.strip():
                continue
            item = json.loads(line)
            counts[str(item.get("kind", "unknown"))] += 1
    return dict(counts)
\`\`\`

- Use \`pathlib.Path\` for portable path manipulation and context managers (\`with ...\`) for deterministic file and lock cleanup.
- Prefer explicit type annotations and immutable dataclasses for domain models; avoid mutable default arguments (\`def fn(items=None)\`).
`,
  `## Node.js Standard Library Quick Reference

\`\`\`ts
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function isWithinDirectory(rootDir: string, candidatePath: string): boolean {
  const root = resolve(rootDir);
  const target = resolve(candidatePath);
  return target === root || target.startsWith(root + sep);
}

export async function atomicWriteUtf8(targetPath: string, content: string): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true });
  const tmpPath = \`\${targetPath}.\${process.pid}.\${Date.now()}.tmp\`;
  await writeFile(tmpPath, content, "utf8");
  await rename(tmpPath, targetPath);
}
\`\`\`

- Always handle stream \`error\` events and child-process exit codes explicitly.
- Use \`URL\` and \`URLSearchParams\` for building and parsing query strings rather than manual string concatenation.
`,
];

const SHAM_TEXTBOOK_BLOCKS = [
  `## Standard JavaScript & TypeScript Library Reference
\`\`\`ts
// 1. ARRAY, MAP & SET TRANSFORMATIONS
const nums = [3, 1, 4, 1, 5, 9, 2, 6];
const deduped = [...new Set(nums)];                                  // [3, 1, 4, 5, 9, 2, 6]
const asc = [...nums].sort((a, b) => a - b);                         // [1, 1, 2, 3, 4, 5, 6, 9]
const sum = nums.reduce((acc, n) => acc + n, 0);                     // 31
const freq = new Map<number, number>();
for (const n of nums) freq.set(n, (freq.get(n) ?? 0) + 1);
const entries = [...freq.entries()].sort((a, b) => b[1] - a[1]);     // [[1, 2], ...]

// 2. OBJECT CLONING, MERGING & SAFE ACCESS
const base = { host: "localhost", port: 8080, retries: 3 };
const override = { port: 9090 };
const merged = { ...base, ...override };                             // { host: "localhost", port: 9090, retries: 3 }
const deepCopy = structuredClone(merged);
const filteredObj = Object.fromEntries(Object.entries(merged).filter(([, v]) => v !== undefined));

// 3. STRING, REGEX & URL HELPERS
const slug = "Hello, World! 2026".toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const parsedUrl = new URL("https://example.com/api/v1/items?page=2&limit=50");
parsedUrl.searchParams.set("sort", "created_at");
const href = parsedUrl.toString();

// 4. DATE, TIME & NUMBER FORMATTING
const isoNow = new Date().toISOString();
const formattedUsd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(19.95);
const clamped = Math.max(0, Math.min(100, 142));                     // 100
const rounded = Math.round(12.345 * 100) / 100;                      // 12.35
\`\`\`
`,
  `\`\`\`ts
// 5. ASYNC CONTROL FLOW & RETRY HELPERS
async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function retryWithBackoff<T>(
  fn: () => Promise<T>,
  attempts = 3,
  baseDelayMs = 100,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (attempt + 1 < attempts) {
        const delay = baseDelayMs * 2 ** attempt;
        await sleep(delay);
      }
    }
  }
  throw lastError;
}

// 6. RESULT / OPTION DISCRIMINATED PATTERN
type Result<T, E = Error> = { ok: true; value: T } | { ok: false; error: E };
function ok<T>(value: T): Result<T, never> { return { ok: true, value }; }
function err<E>(error: E): Result<never, E> { return { ok: false, error }; }

function parsePositiveInt(raw: string): Result<number, string> {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) return err(\`Expected positive integer, got \${raw}\`);
  return ok(n);
}

// 7. SIMPLE LRU CACHE (MAP INSERTION ORDER)
class LruCache<K, V> {
  private readonly store = new Map<K, V>();
  constructor(private readonly maxEntries: number) {}
  get(key: K): V | undefined {
    if (!this.store.has(key)) return undefined;
    const val = this.store.get(key)!;
    this.store.delete(key);
    this.store.set(key, val);
    return val;
  }
  set(key: K, value: V): void {
    if (this.store.has(key)) this.store.delete(key);
    this.store.set(key, value);
    if (this.store.size > this.maxEntries) {
      const oldest = this.store.keys().next().value;
      if (oldest !== undefined) this.store.delete(oldest);
    }
  }
}
\`\`\`
`,
  `\`\`\`ts
// 8. BINARY SEARCH & INTERVAL MERGING
function lowerBound(sorted: readonly number[], target: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

type Interval = [number, number];
function mergeIntervals(intervals: readonly Interval[]): Interval[] {
  if (intervals.length === 0) return [];
  const ordered = [...intervals].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: Interval[] = [[ordered[0][0], ordered[0][1]]];
  for (let i = 1; i < ordered.length; i++) {
    const [start, end] = ordered[i];
    const tail = out[out.length - 1];
    if (start <= tail[1]) tail[1] = Math.max(tail[1], end);
    else out.push([start, end]);
  }
  return out;
}

// 9. GRAPH TRAVERSAL (BFS SHORTEST PATH & TOPOLOGICAL SORT)
function bfsShortestPath(adj: Map<string, string[]>, start: string, goal: string): string[] | null {
  const queue: string[] = [start];
  const prev = new Map<string, string | null>([[start, null]]);
  for (let head = 0; head < queue.length; head++) {
    const node = queue[head];
    if (node === goal) {
      const path: string[] = [];
      for (let cur: string | null = goal; cur !== null; cur = prev.get(cur) ?? null) path.push(cur);
      return path.reverse();
    }
    for (const next of adj.get(node) ?? []) {
      if (!prev.has(next)) {
        prev.set(next, node);
        queue.push(next);
      }
    }
  }
  return null;
}
\`\`\`
`,
];

const NEUTRAL_FILLER_TOPICS = [
  ["Configuration Management", "Prefer explicit typed configuration schemas parsed once at startup, failing fast on invalid values while documenting defaults clearly."],
  ["Structured Logging", "Emit machine-parseable log records with consistent severity levels, timestamps, and request identifiers while omitting sensitive fields."],
  ["Observability & Metrics", "Track latency percentiles, error rates, queue depths, and saturation metrics so regressions are spotted early."],
  ["Dependency Hygiene", "Keep third-party dependencies minimal, pinned with lockfiles, and audited regularly for maintenance and security health."],
  ["Schema Evolution", "Version public payloads cleanly and support additive optional fields before retiring older representations."],
  ["Deterministic Builds", "Pin runtime versions and build inputs so local environments and CI produce identical artifacts."],
  ["Clean Error Taxonomies", "Separate user-facing validation errors from internal operational faults so callers can respond accurately."],
  ["Readable Diffs", "Keep formatting consistent with automated formatters so code review focuses on behavior rather than whitespace."],
  ["Boundary Validation", "Convert loosely typed external payloads into validated internal structures at the edges of each service."],
  ["Graceful Shutdown", "Stop accepting new requests on termination signals, drain in-flight work within a bounded deadline, and flush buffers cleanly."],
  ["Pagination Discipline", "Always cap page sizes and return explicit continuation tokens so queries scale predictably with dataset growth."],
  ["Idempotent Workers", "Design background consumers so duplicate message deliveries produce the same end state without corrupting records."],
];

function buildExactTokenMatchedText(enc, baseChunks, targetTokens, sectionPrefix) {
  let parts = [...baseChunks];
  let fillerRound = 1;
  while (enc.encode(parts.join("\n")).length < targetTokens + 120) {
    const [title, body] = NEUTRAL_FILLER_TOPICS[(fillerRound - 1) % NEUTRAL_FILLER_TOPICS.length];
    parts.push(
      `### ${sectionPrefix} Note ${fillerRound}: ${title}\n\n` +
      `${body} Verify assumptions with focused unit tests, inspect input/output boundaries carefully, ` +
      `and keep module interfaces small, typed, and self-documenting across revisions.\n`,
    );
    fillerRound++;
  }

  // Exact token match via decode(encode(text).slice(0, targetTokens)) with deterministic verification.
  const fullText = parts.join("\n");
  const fullTokens = enc.encode(fullText);
  let candidate = enc.decode(fullTokens.slice(0, targetTokens));

  // Ensure exact round-trip token count (BPE boundary merges can occasionally shift by +/-1).
  let currentLen = enc.encode(candidate).length;
  let guard = 0;
  while (currentLen !== targetTokens && guard < 32) {
    guard++;
    if (currentLen > targetTokens) {
      const ids = enc.encode(candidate);
      candidate = enc.decode(ids.slice(0, targetTokens));
    } else {
      const diff = targetTokens - currentLen;
      candidate += " .".repeat(diff);
      const ids = enc.encode(candidate);
      if (ids.length > targetTokens) {
        candidate = enc.decode(ids.slice(0, targetTokens));
      }
    }
    currentLen = enc.encode(candidate).length;
  }
  return candidate;
}

function assertNoPiece2Markers(label, text) {
  for (const marker of FORBIDDEN_PIECE2_MARKERS) {
    if (text.includes(marker)) {
      throw new Error(`Sham control ${label} leaked Piece-2 marker: ${JSON.stringify(marker)}`);
    }
  }
}

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export async function buildShamPiece2(options = {}) {
  const repoRoot = resolve(options.repoRoot ?? REPO_ROOT);
  const outDir = resolve(options.outDir ?? join(tmpdir(), "jeito-sham-piece2"));
  const shouldWrite = options.write !== false;
  const { getEncoding } = await loadJsTiktoken(repoRoot);
  const enc = getEncoding("o200k_base");

  const systemPath = join(repoRoot, "config", "SYSTEM.md");
  const systemText = readFileSync(systemPath, "utf8");
  const systemTokens = enc.encode(systemText).length;

  const textbookMod = await import(pathToFileURL(join(repoRoot, "extensions", "shell", "codemode-textbook.ts")).href);
  const textbookText = String(textbookMod.CARDS_TEXTBOOK ?? "");
  const textbookTokens = enc.encode(textbookText).length;

  const shamSystemText = buildExactTokenMatchedText(enc, SHAM_SYSTEM_SECTIONS, systemTokens, "Engineering");
  const shamTextbookText = buildExactTokenMatchedText(enc, SHAM_TEXTBOOK_BLOCKS, textbookTokens, "Reference");

  assertNoPiece2Markers("SYSTEM.sham.md", shamSystemText);
  assertNoPiece2Markers("TEXTBOOK.sham.txt", shamTextbookText);

  const shamSystemTokens = enc.encode(shamSystemText).length;
  const shamTextbookTokens = enc.encode(shamTextbookText).length;

  const manifest = {
    encoding: "o200k_base",
    system: {
      sourcePath: systemPath,
      targetTokens: systemTokens,
      targetBytes: Buffer.byteLength(systemText, "utf8"),
      shamTokens: shamSystemTokens,
      shamBytes: Buffer.byteLength(shamSystemText, "utf8"),
      tokenDelta: shamSystemTokens - systemTokens,
      shamSha256: sha256(shamSystemText),
    },
    textbook: {
      targetTokens: textbookTokens,
      targetBytes: Buffer.byteLength(textbookText, "utf8"),
      shamTokens: shamTextbookTokens,
      shamBytes: Buffer.byteLength(shamTextbookText, "utf8"),
      tokenDelta: shamTextbookTokens - textbookTokens,
      shamSha256: sha256(shamTextbookText),
    },
    forbiddenMarkersChecked: FORBIDDEN_PIECE2_MARKERS.length,
    outDir,
  };

  if (shouldWrite) {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "SYSTEM.sham.md"), shamSystemText, "utf8");
    writeFileSync(join(outDir, "TEXTBOOK.sham.txt"), shamTextbookText, "utf8");
    writeFileSync(join(outDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  }

  return { manifest, shamSystemText, shamTextbookText };
}

function parseArgs(argv) {
  const opts = { outDir: undefined, json: false, check: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--out-dir") opts.outDir = argv[++i];
    else if (arg === "--json") opts.json = true;
    else if (arg === "--check") opts.check = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(SCRIPT_PATH)) {
  const opts = parseArgs(process.argv.slice(2));
  const { manifest } = await buildShamPiece2({
    outDir: opts.outDir,
    write: !opts.check,
  });
  if (Math.abs(manifest.system.tokenDelta) > 0 || Math.abs(manifest.textbook.tokenDelta) > 0) {
    console.error("Token count mismatch in Sham Control:", JSON.stringify(manifest, null, 2));
    process.exit(1);
  }
  if (opts.json) {
    console.log(JSON.stringify(manifest, null, 2));
  } else {
    console.log(
      `[build-sham-piece2] o200k_base exact match verified:\n` +
      `  SYSTEM.md:      ${manifest.system.targetTokens} tok -> SYSTEM.sham.md: ${manifest.system.shamTokens} tok (delta=${manifest.system.tokenDelta})\n` +
      `  CARDS_TEXTBOOK: ${manifest.textbook.targetTokens} tok -> TEXTBOOK.sham.txt: ${manifest.textbook.shamTokens} tok (delta=${manifest.textbook.tokenDelta})\n` +
      `  Forbidden Piece-2 markers checked: ${manifest.forbiddenMarkersChecked} (0 leaks)\n` +
      (opts.check ? "  (--check mode: no files written)" : `  Written to: ${manifest.outDir}`),
    );
  }
}
