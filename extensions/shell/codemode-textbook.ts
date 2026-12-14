// Mode-selectable Mastery Textbook for jeito codemode:
// - JEITO_TEXTBOOK_MODE="baseline": legacy bare .d.ts any[] + toy snippets (for A/B control)
// - JEITO_TEXTBOOK_MODE="cards" (default): Pre-Compiled Executed Input->Return Code Cards (zero prose essays)
import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { detectEgoBrowserBin } from "./codemode-ego.ts";
import { formatCodemodeGlobalsHeader } from "./organ-contracts.ts";

export const PLAYBOOKS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../docs/playbooks");

export const BASELINE_HEADER =
  'Run TypeScript or JavaScript calling tools. Input is raw TS/JS (no fence), executed in QuickJS with 1:1 stripped TS, top-level `await`, and `return` — OR `interpreter: "node" | "python3"` for native ESM/TS Node (`node --no-warnings --experimental-strip-types --input-type=module` in `ctx.cwd`) or Python3. ' +
  "Globals: `fs`, `s1`, `spill`, `lib`, `code`, `docs`, `verify`, `tx`, `survey`, `pack()`, `all()`, `data`.";

export const CARDS_HEADER =
  "Run TypeScript or JavaScript calling tools. Input is raw TS/JS (no fence), executed by default in a persistent Node 24 V8 REPL (`interpreter: \"v8\"`, live `[heap:]` across turns, preloaded shadowable `path`/`join`/`resolve`/`os`/`crypto`/`url`/`assert`/`readFileSync` zero-import stdlib, idiomatic `.lines`/`.json()`/`.at(-1)` & iterable list/search results, resilient `.tsx`/`.css`/tsconfig loader, ShapeDigest v2 auto-spill, 1:1 stripped TS, verbatim `r'''...'''` / `r\"\"\"...\"\"\"` raw string literals with zero backtick/`${}` escaping, top-level `await` and `return` where 1-line verb expressions auto-return) — OR `interpreter: \"node\" | \"quickjs\" | \"python3\"` for isolated Node 24, sandboxed QuickJS, or Python 3 (auto-uses `./.venv`, `builtins.jeito` / `import jeito`). " +
  formatCodemodeGlobalsHeader();

export const BASELINE_TEXTBOOK = [
  "## Injected Globals (.d.ts)",
  "```ts",
  "declare const data: Readonly<Record<string, unknown>>; // codemode({ data }) / JEITO_DATA_PATH",
  "declare function text(v: unknown): void;               // Survives throws; return/store do not",
  "declare function pack<T>(v: T, maxTokens?: number): T; // 22K-tok packer (propagates complete:false)",
  "declare function all<T>(fn: (cursor: any, page: number) => Promise<any>, o?: { maxPages?: number }): Promise<{ items: T[]; pages: number; complete: boolean }>;",
  "declare const fs: { read(p: string): Promise<string>; readJson<T = any>(p: string): Promise<T>; exists(p: string): Promise<boolean>; list(p?: string): Promise<string[]> };",
  "declare const s1: { bool(s: any, q: string, o?: any): Promise<{ answer: boolean; probability: number }>; choice(s: any, q: string, c: Record<string, string>, o?: any): Promise<{ choice: string; scores: Record<string, number> }>; score(s: any, q: string, c: string[], o?: any): Promise<{ score: number }>; filter<T>(xs: T[], q: string, o?: any): Promise<T[]>; rank<T>(xs: T[], r: string, o?: { topK?: number }): Promise<Array<{ item: T; score: number; index: number }>> };",
  "declare const spill: { put(v: any, label?: string): Promise<{ id: string; path: string }>; get(id: string, path?: string): Promise<any>; slice(id: string, a?: number, b?: number): Promise<{ text: string }>; search(id: string, pat: string, o?: any): Promise<{ matches: any[] }>; rank(id: string, r: string, o?: any): Promise<any[]>; list(): Promise<{ items: any[] }> };",
  'declare const lib: { save(name: string, fn: Function | string, doc: string, o?: { scope?: "session" | "project" }): Promise<any>; call<T = any>(name: string, ...a: any[]): Promise<T>; list(): Promise<{ lenses: any[] }>; inspect(name: string, o?: any): Promise<any>; remove(name: string, o?: any): Promise<any>; [lens: string]: (...a: any[]) => Promise<any> };',
  "declare const code: { slice(spec: string | { path?: string; symbol?: string; callers?: boolean | number; imports?: boolean | number }, o?: any): Promise<{ ok: boolean; path?: string; hash?: string; imports: any[]; callers: any[]; text: string }> };",
  "declare const docs: { matrix(q: string | string[] | Record<string, any>, o?: any): Promise<{ ok: boolean; questions: any[]; contradictions: any[] }> };",
  "declare const verify: { claims(c: string | string[], o?: any): Promise<{ ok: boolean; results: any[]; summary: any }> };",
  "declare const tx: { transaction<T>(fn: (t: { read(p: string): Promise<any>; edit(input: string): Promise<any>; write(p: string, c: string, overwrite?: boolean): Promise<any> }) => Promise<T>): Promise<T> };",
  "// Also: survey.{code,corpus} + polyfills URL, URLSearchParams, TextEncoder, TextDecoder, structuredClone.",
  "// Tool shapes: tools.find()/tools.ls() -> { entries: string[], items: { path, type, size? }[], complete };",
  "// tools.grep({ output: 'matches' }) -> { matches: { path, line, symbol?, text }[], totalMatches?, complete, cursor? };",
  "```",
  "",
  "## Playbooks",
  "```ts",
  "// 1. Cross-package monorepo imports & callers (1 turn, edit-ready hashes)",
  'const [c, s] = await Promise.all([tools.read({ path: "pkg/a.ts", connect: true }), code.slice("pkg/a.ts:fn", { callers: true })]);',
  "return { hash: c.hash, imports: s.imports.length, callers: s.callers.length };",
  "// 2. Evidence spill (>22K tok) & JSONPath-lite slice",
  'const ev = await spill.put({ files: [{ name: "a.ts" }] }, "scan");',
  'return await spill.get(ev.id, "files[0..0].name");',
  "// 3. Compounding lib.* lenses & System One triage",
  'await lib.save("double", async (n: number) => n * 2, "Double n");',
  'const top = await s1.rank(["docs/a.md: routing", "docs/b.md: css"], "Owns routing?", { topK: 1 });',
  "// 4. Rollback-safe tx.transaction",
  'await tx.transaction(async t => { const r = await t.read("src/cfg.ts:1..20"); await t.edit(`[${r.path}#${r.hash}]\\nREPLACE 5:\\n+export const LIMIT = 22_000;`); });',
  '// 5. Typed data & native Node TS (interpreter: "node" runs ESM TS in ctx.cwd)',
  'const limit: number = Number(data.threshold ?? 10); // node: import { fn } from "./src/mod.ts";',
  "```",
].join("\n");

export const CARDS_TEXTBOOK = [
  "## jeito Codemode Quick Reference (Executed Input -> Return Cards)",
  "```ts",
  "// =============================================================================",
  "// 1. LIVE NODE 24 V8 REPL (default), [heap:], @patch, {{@...}}, @ping & CoW worlds",
  "// =============================================================================",
  "// Default runtime: persistent Node 24 V8 REPL (`interpreter: \"v8\"`). Test 2–5L assumptions alone before embedding in >=80L scripts.",
  "// Top-level & `export` bindings survive across turns in live `[heap:]` (with `[stale-frame: src/x.ts edited (note: await import() auto-reloads fresh disk bytes)]` on mtime drift + `s.rerun(\"name\")`);",
  "// Ambient zero-import stdlib (`path`/`join`/`resolve`/`os`/`tmpdir`/`crypto`/`createHash`/`url`/`assert`/`readFileSync`) + idiomatic `(await read(p)).lines`/`.json()`/`.at(-1)` & iterable `find`/`ls`/`grep`/`docs_search` are natively live.",
  "// >32 KB V8 returns auto-spill with Anomaly-First ShapeDigest v2 (`ev_xxx`, inside the 42 KB outer cap).",
  "// Live API exploration & schema skeleton (cached in `[heap:]` across turns — zero re-fetching, <=30L recursive type+length+sample):",
  'const api = await (await fetch(url)).json(); return shape(api); // e.g. { benchmarks: Array(533)<{ id: string, rows: number }> }',
  "export const spec = await fs.read(\"src/app.ts\");                     // survives in [heap: spec(10.2KB)] across turns",
  'export async function auditRoutes(g: string) { return await grep(g).take(5); } // live in [heap:] + callable via tools({ request: "lib:auditRoutes", arguments })',
  "// Fail-closed <5ms AST import-safe workspace libs (`ws.<stem>`): auto-imports on first access, caches in [heap: ws.<stem>], refuses unsafe CLI scripts before import()!",
  'const mailEvents = await ws.gmail.listCalendarEvents({ maxResults: 5 }); // first receipt lists typed signatures: `[Workspace libs: ws.gmail (async fetchMail({ sinceDays?, limit? }), async listCalendarEvents({ timeMin?, maxResults? }))]` · inspect `ws.$signatures`',
  "// Range-scoped @patch (SparseCellView) + @options timeout override (syntax slips leave cm-3 uncorrupted w/ ±5L window):",
  "// codemode({ code: '// @patch cm-3:10..30\\n// @options: {\"timeout_ms\": 180000}\\nREPLACE MATCH:\\n-const limit = 10;\\n+const limit = 250;' })",
  "// -> [cm-4#A1B2C3D4 · 22L · frame: cm:4 · heap: spec(10.2KB), auditRoutes() · iterate: // @patch cm-4]",
  "// Carrier-safe {{@<ns>:<selector>}} zero-copy piping (0 JSX collision, 0 /bin/bash RCE, single-hop):",
  "// codemode({ data: { report: '{{@sa:scout}}', slice: '{{@file:src/a.ts:1..20:raw}}' }, code: 'return data.slice.length;' })",
  "// bash({ command: 'jq \".items | length\"', stdin: '{{@cm:last.json}}' })  // streams to fd 0; inline {{@sh:1}} -> 0o400 path",
  "// Quiet @ping delegation (0 B ingested until pulled) & draft:last recovery on rejected >=1.5 KB calls:",
  "// subagent({ name: 'impl-auth', delivery: 'ping', attach: ['prompt:last', 'diff:HEAD'], task: 'Implement auth fix' }) -> 🔔 [Subagent ping · sa:impl-auth] -> Verify {{@sa:impl-auth}}",
  "// Baseline HEAD comparison & CoW shootouts: probe.test(spec, { baseDiff: true }) · tx.fork({ planA, planB }, { test: \"npm test\" })",
  "// Instant multi-branch CoW twins (`cwd: \"@lab\"`, `\"@lab:a\"`, `\"@lab:b/sub\"`) on ordinary tools (real checkout untouched):",
  "const vs = await lab.diff({ from: 'a', to: 'b' }); await lab.promote({ branch: 'a' }); await lab.sync({ branch: 'b' }); // 3-way merge + lab.list()/reset()",
  "",
  "// Batch independent lookups & multi-step transforms here (1-2 canonical shapes per action).",
  "// 1a. Parallel orchestration: batch({...}) & polymorphic all(Array | PlainObject | cursorFn, { settle? })",
  'const { hits, callers } = await batch({ hits: grep("prepareSourceAuthority"), callers: refs("src/tools/edit.ts:execute") }); // or Promise.all([...])',
  'const [pkg, tsFiles] = await all([fs.readJson("package.json"), find("src/**/*.ts")]);',
  'const settled = await all({ a: read("src/a.ts"), b: read("src/maybe-missing.ts") }, { settle: true });',
  '// -> { a: { ok: true, value: { ok: true, path: "src/a.ts", hash: "4B55EA5F", text: "...", rawText: "...", complete: true } },',
  '//      b: { ok: false, error: "Read failed (src/maybe-missing.ts): ENOENT" } }',
  'const paged = await all((cursor) => tools.grep({ pattern: "TODO", cursor }), { maxPages: 5 });',
  "// -> { items: [{ path, line, symbol?, text }, ...], pages: 2, complete: true }",
  "",
  "// 1b. File discovery & local filesystem helpers (uniform cwd param; never walk node_modules)",
  'const { entries, items, complete } = await find("**/*.md");',
  '// -> { entries: string[], items: [{ path: "README.md", type: "file", size: 4120 }], complete: true } (same for ls("src"))',
  'const tree  = await ls("extensions/shell", { view: "tree", depth: 2 });',
  'const raw   = await fs.read("package.json");                          // plain string (reads raw file without line numbers)',
  'const pkgJ  = await fs.readJson<{ name: string }>("package.json");    // parsed JSON object (secrets redacted)',
  'const upd   = await fs.updateJson("data.json", (doc) => { doc.ok = true; }); // host secret-preserving atomic write + leaf `changes` + SnapshotStore #HASH',
  'const hasF  = await fs.exists("src/index.ts");                        // boolean',
  'const stF   = await fs.stat("src/index.ts");                          // { exists: true, isFile: true, isDir: false, size: 1842, mtimeMs: 173... }',
  'const stats = await fs.statBatch(["src/a.ts", "docs/missing.md"]);',
  '// -> [{ path: "src/a.ts", exists: true, isFile: true, isDir: false, size: 812, mtimeMs: 173... },',
  '//     { path: "docs/missing.md", exists: false, isFile: false, isDir: false, size: 0, mtimeMs: 0 }]',
  'const lines = await fs.readLines("logs/app.log", { start: 1, limit: 100, grep: "ERROR" });',
  '// -> { totalLines: 1420, lines: [{ line: 88, text: "ERROR timeout" }], complete: true }',
  'const tail  = await fs.readLines("logs/app.log", { tail: 10, grep: "ERROR" }); // last 10 matching lines with true 1-based line numbers',
  'const jsonl = await fs.readJsonl("runs/eval.jsonl", { tail: 5, grep: "FAIL" }); // collapses >240ch thoughtSignature/base64 unless raw:true',
  '// -> { totalLines: 512, rows: [{ line: 42, data: { caseId: "s03", status: "FAIL" } }], parseErrors: 0, complete: true }',
  'await fs.mkdir("tmp/out"); await fs.write("tmp/out/note.txt", "hi\\n"); await fs.copy("a.txt", "tmp/out/a.txt"); const names = await fs.readdir("tmp/out");',
  'const tmpOut = await fs.withTempDir(async (dir) => { await fs.write(join(dir, "in.txt"), "ok"); return dir; }); // auto mkdtempSync + rm -rf in finally',
  "",
  "// 1c. Raw string literals, structured data payload & structural packer",
  "// r'''\\n...\\n''' strips at most 1 immediate newline after r''' and before closing ''' (never auto-dedenting; r#'''...'''# if body has ''').",
  "const snippet = r'''",
  "export const fmt = (id: string) => `item:${id}`;",
  "''';",
  "// Structured JSON input via codemode({ data: { threshold: 20, ids: ['a','b'] } }) -> frozen globalThis.data (QuickJS/Node) or jeito.data (Python 3)",
  "const threshold = Number(data.threshold ?? 20);",
  "const packed = pack(largeObject, 8000); // shrinks safely to <=8K tokens, sets complete:false if truncated",
  "",
  "// 1d. Alternate runtimes (structured tool return parity in ctx.cwd, 1:1 error lines; default is persistent \"v8\")",
  '// interpreter: "node"    -> Isolated Node 24 ESM + resilient .tsx/alias/CSS loader + native node:sqlite; import real project modules directly:',
  "//   import { mergeWindows } from './src/session/merger.ts';",
  "//   const r = await read('src/session/merger.ts:1..40'); // -> { ok: true, path, hash, text, rawText }",
  "//   const out = mergeWindows([{ ts: 2000, id: 'b' }, { ts: 500, id: 'a' }]);",
  "//   return { hash: r.hash, windows: out.length, sample: out[0] };",
  "//",
  '// interpreter: "quickjs" -> Sandboxed QuickJS (1:1 stripped TS, zero host fs/process access; same tool/prelude contract)',
  '// interpreter: "python3" -> Python 3 (auto-uses ./.venv; `import jeito` or ambient `jeito.*`); run live repro / randomized fuzz suites with 0 stray repo files:',
  "//   import random",
  "//   from app.merger import merge_windows",
  "//   from app.events import Event",
  "//   r = jeito.read('app/merger.py:1..40') # -> dict { 'ok': True, 'path': 'app/merger.py', 'hash': '...', 'rawText': '...' }",
  "//   rng = random.Random(42)",
  "//   evs = [Event(ts=rng.randint(0, 5000), kind='tick') for _ in range(200)]",
  "//   assert len(merge_windows(evs)) >= 1",
  "//   jeito.store('fuzz_ok', True)",
  "",
  "// 1e. Notebook persistence, $last, cell replay & // @patch",
  "// Top-level JSON-serializable bindings auto-carry forward (<=8MB) & `export async function helper()` auto-imports across cells.",
  'export async function helper(p: string) { return (await read(p)).hash; }',
  'await store("checkpoint", { step: 2, ids: ["a", "b"] }); // shared across quickjs, node, python3',
  'const prevReturn = await $last;                          // alias for await load("_last") (previous cell return value)',
  'const saved      = await load("checkpoint");             // { step: 2, ids: ["a", "b"] }',
  '// Cells: codemode({ id: "cm-N", action: ["show"|"run"|"clone"|"list"], resume?: true }) or // @patch _last / // @patch cm-N#HASH',
  "// Patch in place without rewriting (`// @patch`, `// @patch cm-3#A1B2C3D4`, `REPLACE MATCH:`, `REPLACE N..M:`, `DELETE`, `INSERT`).",
  "",
  "// 1f. Zero-Wall Memory (`last.<tool>`, `last.all()`, `$frame()`, `[STALE]` tracking) & Collection Iterables",
  "// Every prior tool result is synchronously accessible as a live decorated object (0 re-reads, 0 re-parsing):",
  'const prevCallers = last.refs.callers.map((c) => `${c.path}:${c.line}`); // non-enumerable Array delegation on refs/grep/find/ls/docs_search',
  'const allReads    = last.all("read").map((r) => r.path);                 // full session history for a tool',
  'const scoutReport = $frame("sa:scout");                                  // sync FrameStore lookup (self + parent frames)',
  'const parsedDoc   = (await read("data/huge.jsonl")).json();              // parses unclipped JSON/JSONL (alias .jsonl()) directly from disk on demand',
  'const pkgDeps     = await sh.json`npm ls --json --depth=0`;              // typed shell JSON output (0 manual JSON.parse)',
  "// If a file backing `last.<tool>` changes on disk, the receipt automatically warns `[stale-frame: last.<tool> (src/x.ts edited) (note: await import() auto-reloads fresh disk bytes)]`.",
  "",
  "// =============================================================================",
  "// 2. CODE GRAPH, SYMBOL READS & KNOWLEDGE VAULT CLOSURE",
  "// =============================================================================",
  "// Found a file in a >15-file repo? Pair ::Symbol read + refs in 1 turn (not :full + sibling find):",
  'const [hit] = (await find("*OrderSummary*")).entries;',
  'const [targetSym, targetNb] = await all([read(`${hit}::OrderSummary`), refs(`${hit}::OrderSummary`)]);',
  "",
  "// 2a. Targeted reads (prefer ::Symbol on multi-file modules; batch read([...]) directly on <=15 small files)",
  'const r = await read("src/tools/edit.ts:1..30"); // ":full" for full file; raw text is read("a.ts:raw").rawText (raw is boolean!)',
  '// -> { ok: true, exists: true, status: "shown", path: "src/tools/edit.ts", hash: "4B55EA5F",',
  '//      text: "[src/tools/edit.ts#4B55EA5F]\\n1:...", rawText: "...", raw: false, full: false, summarized: false, complete: true, edges }',
  'const sym = await read("src/orders/pricing.ts::applyDiscount");',
  "// -> numbered symbol body + [Connected] footer with 1-hop parameter/return types & top prod callers + #HASH edit authority",
  'const many = await read(["src/a.ts", "src/b.ts"]);',
  '// -> { ok: true, status: "success", complete: true, files: [{ ok: true, path: "src/a.ts", hash: "...", text: "...", rawText: "..." }, ...] }',
  'const unchanged = await read("src/a.ts#4B55EA5F"); // confirms bytes unchanged without re-sending file body',
  "",
  "// 2b. Exact & conceptual search + fluent Pipe chains (.filter/.map/.pick/.groupBy/.sortBy/.take/.count/.read/.s1Rank)",
  'const g = await tools.grep({ pattern: "prepareSourceAuthority" });',
  '// -> { ok: true, status: "success", mode: "matches", complete: true, textFilesComplete: true,',
  '//      matches: [{ path: "src/core/source-authority.ts", line: 44, symbol: "prepareSourceAuthority", text: "export function ..." }],',
  "//      totalMatches: 7, groups: [{ path, matchCount }], cursor?: string }",
  'const grouped = await grep("prepareSourceAuthority", { glob: "src/**/*.ts" }).groupBy("path").sortBy("count", "desc").take(10);',
  'const astHits = await grep({ ast: "applyDiscount($A, $$$B)", glob: "src/**/*.ts" }); // 17-lang AST pattern + captures + SnapshotStore #HASHes',
  'const rankedCode = await grep("how does snapshot authority interact with multi-file edit", { output: "ranked" });',
  "// -> { ok: true, status: 'success', mode: 'ranked', complete: true, targets: [...], connections: { definitions, callers, callees } }",
  "",
  "// 2c. Structural graph, 1-call causal neighborhood, shared-state & sibling symmetry (tools.refs / refs)",
  'const nb = await tools.refs({ target: "src/orders/pricing.ts::applyDiscount" }); // shorthand: refs("src/orders/pricing.ts::applyDiscount")',
  'const routeRef = await refs("POST /api/orders/quote");         // cross-stack HTTP/SQL/Symbol.for contracts (`sql:orders`, `Symbol.for("key")`)',
  'const topo = await refs("src/orders/");                        // subsystem topology map (entry points, hubs, cross-dir edges)',
  'const fused = await refs({ queries: ["applyDiscount", "checkout", "tax"] }); // multi-query bridge/subgraph fusion in 1 call',
  'const clue = await refs("how pricing syncs to checkout");      // plain-English cluster pinning -> ranked symbol spine + [caller#HASH] islands',
  'const trace = await refs("OptionSwitcher.config");             // prop/value-trace across producers & consumers',
  "// -> {",
  '//   ok: true, status: "success", target: "src/orders/pricing.ts::applyDiscount", complete: true,',
  "//   imports: { ok: true, items: [{ path, symbol, specifier, line }], total: 2, complete: true },",
  "//   callers: { ok: true, items: [{ path, line, symbol, preview }], total: 4, complete: true }, // nb.callers.items!",
  "//   docs: { ok: true, items: [{ path, title }], total: 1, complete: true },",
  "//   coupled: { ok: true, items: [{ path, score }], total: 1, complete: true },",
  "//   neighborhood?: { ... }, // top prod [caller#HASH] +/-3L windows registered in SnapshotStore!",
  "// }",
  "// Because SnapshotStore records caller hashes from refs(), Turn-2 edit() on callers succeeds with 0 extra read() calls!",
  'const writers = await refs("cm-store.json");                   // auto-routes DB/file/lock/storage targets to shared-state Writers/Readers/Timers',
  "// -> { ok: true, target: 'cm-store.json', state: { writers: [...], readers: [...], timers: [...], syncIo: [...] }, complete: true }",
  'const peers   = await refs("src/CardA.tsx", { view: "compare" }); // sibling prop/hook co-wiring outlier matrix',
  "// -> { ok: true, target: 'src/CardA.tsx', comparison: { siblings: [...], outliers: [{ path, symbol, reasons }] }, complete: true }",
  'const chain   = await refs("src/a.ts", { bridgeTo: "src/b.ts" }); // shortest causal chain across workspace/barrel imports',
  'const cycles  = await refs("extensions/shell", { cycles: true }); // Tarjan SCC cycle detection + barrel cut-points',
  "",
  "// 2d. Knowledge vault & ADR supersession closure (docs_search)",
  "// Batch multiple queries + !glob exclusions in 1 call.",
  "// NEVER .map() away closureComplete, supersededBy, or corpus.exhaustiveLiteralZero!",
  'const vault = await tools.docs_search({ queries: ["RFC-204", "SLA"], glob: "!catalog/**", limit: 25 });',
  "// -> {",
  '//   ok: true, status: "success", complete: true, page: 1, totalPages: 1,',
  "//   closureComplete: true, // true => transitive supersedes/supersededBy chain completely resolved!",
  "//   corpus: {",
  "//     totalDocsInScope: 44, matchedDocs: 6, excludedByGlob: 220,",
  '//     byTopDir: { "rfc": 18, "runbooks": 14, "specs": 12 },',
  "//     exhaustiveLiteralZero: false, // true when hits.length === 0 => literal absence proved across ALL totalDocsInScope docs!",
  "//   },",
  "//   hits: [{",
  '//     path: "docs/rfc/RFC-204.md", selector: "docs/rfc/RFC-204.md:1..48", read_selector: "docs/rfc/RFC-204.md:1..48",',
  '//     title: "RFC-204: Token TTL", lines: "1..48", score: 14.82, snippet: "...",',
  '//     authorityRole: "superseded", current: false, status: "superseded",',
  '//     superseded: true, supersededBy: "docs/rfc/RFC-218.md", supersedes: ["RFC-109"], amends: [],',
  '//     closureVia: "frontmatter.supersededBy", updated: "2026-03-10", contentHash: "9f2a...",',
  "//   }],",
  "//   conflicts: [{ kind: 'numerical_conflict', key: 'token_ttl', reason: '...', claimA: { path, readSelector, lines, claim }, claimB: { path, readSelector, lines, claim } }],",
  "// }",
  'const claims = await docs_search("retry timeout policy", { glob: "!catalog/**", view: "claims" });',
  "// -> { ...above, view: 'claims', claimsLedger: { query, activeNormative: [...], supersededHistorical: [...], untrustedWeb: [...], conflicts: [...] } }",
  'const negProof = await docs_search({ query: "webhook-signing-v1", glob: "catalog/**" });',
  "// If negProof.hits.length === 0 && negProof.corpus?.exhaustiveLiteralZero === true => absence across catalog/** proved in 1 call!",
  "// Follow up ONLY on active winning sections + verify cited file paths exist on disk in 1 parallel batch:",
  'const activeSelectors = vault.hits.filter((h) => h.current !== false).map((h) => h.read_selector);',
  'const [activeDocs, pathChecks] = await all([read(activeSelectors), fs.statBatch(citedRelativePaths)]);',
  "",
  "// 2e. Relational .sql()/sql(), HTML DOM .$()/.tables()/.jsonLd() & Comment-Preserving .yaml()/.jsonc()/.toml()",
  "// Treat incident dumps, CSV/JSONL exports, code graphs, and session frames as SQL-queryable tables:",
  'const failingRows = (await read("dumps/incident.jsonl")).sql("SELECT id, status, latency_ms FROM t WHERE status = \'error\' ORDER BY latency_ms DESC LIMIT 10");',
  'const planRows    = await sql("data/events.db", "EXPLAIN QUERY PLAN SELECT * FROM events WHERE user_id = ? ORDER BY ts DESC LIMIT 20", [42]);',
  'const crossStack  = await sql("SELECT s.file, s.name, c.target_symbol FROM code_symbols s JOIN code_contracts c ON s.file = c.source_file WHERE c.target_symbol LIKE \'http:%\'");',
  'const hotVsDead   = await sql("SELECT s.file, s.name, COALESCE(tc.count, 0) AS hits FROM code_symbols s LEFT JOIN trace_calls tc ON s.file = tc.file AND s.name = tc.name ORDER BY hits DESC");',
  '// Built-in virtual tables in sql(): code_symbols, code_edges, code_contracts, session_frames, trace_calls, docs_claims, ui_elements (plus `FROM t` / `FROM rows` on `.sql()` & file literals).',
  "// Lossless HTML DOM query handle on both read('*.html') and web_fetch cached sidecars (0 HTML regex!):",
  'const pricingHtml = await read("fixtures/pricing.html");',
  'const h1Text      = pricingHtml.$("h1").text();',
  'const htmlTables  = pricingHtml.$("table#plans").tables(); // expands rowspan/colspan into structured row objects',
  'const schemaLd    = pricingHtml.jsonLd(); const hyd = pricingHtml.hydration(); // JSON-LD & __NEXT_DATA__/hydration JSON',
  'const fetchedDoc  = html(await (await fetch(url)).text()); // standalone HTML/DOM handle: fetchedDoc.tables(), fetchedDoc.jsonLd(), fetchedDoc.$("h1").text()',
  'const webTables   = last.web_fetch.tables();               // direct DOM tables from cached .cache/web/*.html sidecar',
  'const webLd       = last.web_fetch.jsonLd();',
  "// Comment-preserving structured config handles (preserve comments, ordering & formatting on save):",
  'const jsoncCfg = (await read("tsconfig.json")).jsonc(); // .toJSON() returns parsed data; .data/.get/.set/.save preserve comments (.yaml() & .toml() too)',
  "",
  "// =============================================================================",
  "// 3. ZERO-RETRY EDITS, TYPE CHECKING, REFACTORS, GIT & CoW WORLDS",
  "// =============================================================================",
  "// 3a. Atomic multi-file edit (REPLACE MATCH: default for JSX/TSX & multi-line, REPLACE SYMBOL for whole fns, REPLACE N..M: quick 1-3L)",
  'const ed = await edit(r\'\'\'',
  "[src/orders/pricing.ts#4B55EA5F]",
  "REPLACE MATCH:",
  " export function applyDiscount(cents: number, bps: number): number {",
  "-  return Math.round(cents * (1 - bps / 10000));",
  "+  const clamped = Math.max(0, Math.min(10_000, bps));",
  "+  return Math.round((cents * (10_000 - clamped)) / 10_000);",
  " }",
  "",
  "[src/orders/checkout.ts#E5F60718]",
  "REPLACE SYMBOL formatTotal:",
  "+export function formatTotal(cents: number): string {",
  "+  return `$${(cents / 100).toFixed(2)}`;",
  "+}",
  "''', \"auto\"); // optional 2nd arg: verify shell cmd or \"auto\" (reverse-graph affected tests)",
  '// -> { ok: true, status: "success", files: [{ path: "src/orders/pricing.ts", status: "edited", effect: "modified", hash: "77C1A20B" }, ...], verify?: { ok: true, exitCode: 0, output: "..." } } // status: "success" | "partial" | "error"',
  "",
  "// Structured multi-hunk edit shape (also supported):",
  'await tools.edit({ edits: [{ file: r.path, hash: r.hash, replace: [[10, 12, r\'\'\'\\nexport const ok = `id:${id}`;\\n\'\'\']], insertAfter: [[20, code]], insertBefore: [[5, hdr]], delete: [[25, 27]] }], verify: "npm test" });',
  "",
  "// Create new file or deliberate full rewrite:",
  'await write("src/orders/currency.ts", "export const CURRENCY = \'USD\';\\n"); // pass { overwrite: true } to replace existing',
  "",
  "// 3b. Scoped LSP type validation (ALWAYS run after interface/prop/TSX/multi-file edits; node --test does NOT type-check!)",
  'const lsp = await lsp_validate(["src/orders/pricing.ts", "src/orders/checkout.ts"]); // alias: verify.lsp([...])',
  '// -> { ok: true, status: "success", clean: true, checked: 2, errors: 0, files: [{ path, status: "clean" }], skipped?: [] }',
  "// On error -> { ok: false, status: 'error', clean: false, checked: 2, errors: 1, files: [{ path, status: 'error', diagnostics: [{ line, column, severity, message }] }] }",
  "",
  "// 3c. Semantic diffs & AST/LSP refactors",
  'const impact   = await diff({ view: "impact" });   // { impact: { importers, tests, docs, coupled, unmodifiedCallers } }',
  'const seams    = await diff({ view: "seams" });    // { seams: { alerts, exportedSurface, parallelImplementations, schemaAndMigrationSeams } }',
  'const behavior = await diff({ view: "behavior" }); // HEAD vs worktree CoW behavioral diff + Tier-1 tests (also supports { source: "HEAD~1..HEAD", view: "behavior" })',
  "// -> { ok: true, status, view: 'behavior', complete: true, changed, behavior: { changedFiles, probedExports, verifiedDeltas, regressions, collateralShifts, tier1Tests }, text }",
  'const renamed  = await refactor.rename({ path: "src/a.ts::calcTotal", newName: "computeTotal", dryRun: true }); // line optional with path::Symbol',
  "// -> { ok: true, status: 'success', dryRun: true, files: [{ path, edits: 3, beforeHash, hash }], totalEdits: 5 } (set dryRun: false to apply)",
  'const moved    = await refactor.moveFile({ from: "src/old.ts", to: "src/new.ts" });',
  "// -> { ok: true, from: 'src/old.ts', to: 'src/new.ts', updatedImporters: ['src/index.ts'] }",
  'const split    = await refactor.extract({ from: "src/big.ts::[fnA,fnB]", to: "src/part.ts", verify: "npm test" });',
  "",
  "// 3d. Git & GitHub queries (all accept cwd; never shell out to git/gh for read-only inspection)",
  'const st   = await git.status();                                           // { branch, head, clean, staged, modified, untracked }',
  'const gd   = await git.diff({ path: "src/a.ts" });                         // { diff, output, truncated, bytes }',
  'const gl   = await git.log({ limit: 10, path: "src/a.ts", oneline: true }); // { commits: [{ sha, shortSha, date, author, subject }] }',
  'const shw  = await git.show("HEAD~1", { patch: true });                    // { sha, author, date, message, files, patch? }',
  'const blm  = await git.blame("src/a.ts", 10, 40);                          // { lines: [{ startLine, endLine, sha, author, date, summary }] }',
  'const mb   = await git.mergeBase("HEAD", "main");                          // { sha }',
  'const mrg  = await git.resolveConflict({ path: "src/a.ts", apply: false }); // preview first; apply: true to write resolved file',
  'const pr   = await gh.pr(142); const checks = await gh.checks(142); const threads = await gh.reviewThreads(142);',
  "",
  "// 3e. Rollback-safe transactions & CoW design shootouts (tx.*)",
  "await tx.transaction(async (t) => {",
  '  const cfg = await t.read("src/cfg.ts:1..25");',
  '  await t.edit(`[${cfg.path}#${cfg.hash}]\\nREPLACE MATCH:\\n-export const LIMIT = 10;\\n+export const LIMIT = 25;`);',
  '  const run = await sh("npm test");',
  "  if (run.exitCode !== 0) throw new Error(run.output); // auto-rolls back src/cfg.ts to exact pre-image",
  "});",
  "// Competing CoW design shootouts (async closure recorder or patch strings; supports { test, discriminate, preview }):",
  "const shootout = await tx.fork(",
  "  {",
  '    mapCache: async (s) => { await s.write("src/cache.ts", mapCacheSrc); },',
  '    lruRing:  async (s) => { await s.edit(`[src/cache.ts#${r.hash}]\\nREPLACE MATCH:\\n-const MAX = 100;\\n+const MAX = 64;`); },',
  "  },",
  '  { test: "npm test", discriminate: "src/cache.ts::evict" }, // optional preview: { url, viewports } for side-by-side visual diff',
  ");",
  "// -> { ok: true, status: 'ready', plans: { mapCache: {...}, lruRing: {...} }, matrix: [...], recommended?: 'lruRing', discrimination? }",
  "",
  "// 3f. Zero-Disk `patch()`, Transitive `?rev=` Time-Travel Imports, `lab.compare` / `lab.bisect` & `RESUME patch_draft_N`",
  "// Algebraic callers/AST edit (tracks import aliases & parks residue atomically) & partial-failure recovery (never re-type parked valid files!):",
  "// edit(\"[CALLERS OF src/orders/pricing.ts::applyDiscount]\\nREWRITE: applyDiscount($A, $R) => applyDiscount($A, toBps($R))\") // or [AST src/**/*.ts]",
  "// edit(\"RESUME patch_draft_1\\n[src/orders/checkout.ts#FRESH_HASH]\\nREPLACE MATCH:\\n-old\\n+new\")",
  "// Optional zero-disk virtual staging when testing speculative refactors before writing disk (`await p.commit()` required to land!):",
  'const p = patch("discount-bps"); await p.replaceSymbol("src/orders/pricing.ts::applyDiscount", newFn); await p.rewrite(last.refs, s => s.code); await p.import("./src/orders/pricing.ts"); p.residuals(); await p.lsp(); await p.commit({ verify: "npm test" });',
  "// Transitive time-travel imports (compare HEAD vs worktree vs @lab:a in the same V8 cell):",
  'const prodEngine = await import("./src/orders/pricing.ts?rev=HEAD");',
  'const labEngine  = await import("./src/orders/pricing.ts?rev=@lab:a");',
  "// Multi-branch @lab comparison matrix & log2(N) hunk-level ddmin bisection (never mutates real checkout):",
  'const labCmp = await lab.compare(["a", "b"], { test: "npm test", lsp: true }); // -> { ok, recommended, matrix: [{ branch, passed, lsp }] }',
  'const culprit = await lab.bisect({ good: "HEAD", bad: "current", check: "npm test" }); // isolates 1 bad hunk out of N in <=log2(N)+2 probes',
  "",
  "// =============================================================================",
  "// 4. 1-STRIKE PROBES, LOCKED-TEST GRADUATION & CONCURRENCY (Chronos)",
  "// =============================================================================",
  "// 4a. Stateful locked-test reproduction -> in-place edit -> zero-retype disk graduation",
  "const spec = r'''",
  'import { describe, it, expect, vi } from "vitest";',
  'import { resolveOrderId } from "./Cart";',
  'describe("Cart", () => {',
  '  it("falls back to localStorage when getLocalOrder returns undefined", () => {',
  '    const getLocalOrder = vi.fn(() => undefined);',
  '    expect(resolveOrderId("ord-key", getLocalOrder)).toBe("stored-123");',
  "  });",
  "});",
  "''';",
  'const p1 = await probe.test(spec, { id: "cart", near: "src/Cart.tsx", baseDiff: true });',
  '// -> { ok: true, status: "PASS", probeId: "cart", discriminating: true, transition: "HEAD_FAIL -> WORKTREE_PASS",',
  '//      head: { passed: false, exitCode: 1 }, worktree: { passed: true, exitCode: 0 }, basePassed: false, worktreePassed: true }',
  "// Patch the saved probe draft in place instead of re-typing 300 lines:",
  'const p2 = await probe.edit("cart", r\'\'\'',
  "REPLACE MATCH:",
  '-    expect(resolveOrderId("ord-key", getLocalOrder)).toBe("stored-123");',
  '+    expect(resolveOrderId("ord-key", getLocalOrder)).toBe("stored-123");',
  '+    expect(getLocalOrder).toHaveBeenCalledOnce();',
  "''', { run: true });",
  "// Graduate the verified draft straight onto disk (atomically writes + records SnapshotStore #HASH):",
  'const grad = await probe.promote("cart", "specs/cart.spec.tsx"); // or 1-arg probe.promote("specs/cart.spec.tsx") for "last"',
  'await probe.promote("cart", "specs/existing.spec.tsx", { append: true }); // appends verified tests directly to an existing spec without re-typing!',
  '// -> { ok: true, probeId: "cart", path: "specs/cart.spec.tsx", hash: "9A1B2C3D", lines: 9, bytes: 312 }',
  "// Or run an existing modified/new workspace test file directly on HEAD vs worktree (inherits compound .browser.test.tsx suffixes & falls back to python3 -m unittest):",
  'const existingCheck = await probe.test({ path: "tests/test_delivery.py", baseDiff: true });',
  "",
  "// 4b. Continuous invariant guards & causal bug localization",
  'const guard = await probe.save("ledger-inv", "async () => { /* throw if invariant breaks */ }", { timeoutMs: 250 });',
  '// -> { ok: true, name: "ledger-inv", count: 1, path: "..." } (continuous <250ms post-edit invariant guard; probe.list/remove/runAll)',
  'const whyHead = await probe.why({ cmd: "npm test", baseRef: "HEAD~1", targetRef: "HEAD" });',
  '// -> { ok: true, mode: "whyDid", status: "PROVEN", baseRef: "HEAD~1", targetRef: "HEAD", provenLinks: [...], opaqueDiffs: [...], summary: "..." }',
  'const xrayHit = await probe.xray({ at: "src/session/merger.ts:42", cmd: "npm test", capture: ["skew", "window"], do: { skew: 0 } });',
  '// -> { ok: true, hit: true, captured: { skew: 1001, window: { start: 0, end: 1000 } }, flipped: true, transition: "FAIL -> PASS", causalProof: "..." }',
  "// (probe.why({ at, cmd, capture, do: { skew: 0 } }) also delegates to probe.xray!)",
  'const semDiff = await probe.diff("src/session/merger.ts::mergeWindows");',
  '// -> { ok: true, equivalent: false, divergentCount: 1, classes: [{ ... }], summary: "..." }',
  "",
  "// 4c. Deterministic concurrency, race & event-loop stall verification + mutation checks",
  'const race = await verify.race("npm test", { actors: 4, schedules: 8, stallThresholdMs: 100 });',
  '// -> { ok: false, schedule: { ok: false, schedulesRun: 8, failingSeed: "0x4a91f0c2", reproducible: true, violations: [...] } }',
  'const closureRace = await verify.race([() => debit("a", 50), () => debit("a", 50)], { setup: () => reset("a", 60), invariant: () => balance("a") >= 0, schedules: 8 });',
  'const inlineRace = await verify.race({ setup: "async ({ dir, fs, path }) => initStore(dir, fs, path)", actor: "async ({ dir, fsp, path, actorIndex }) => appendEntry(dir, actorIndex)", invariant: "async ({ dir, fs, assert }) => assertNoLostUpdates(dir, fs, assert)", actors: 4, schedules: 8 });',
  "// -> { ok: boolean, schedule: { ok, schedulesRun, failingSeed?, reproducible?, violations: [...] } } (inline multi-actor mode)",
  'const muts = await verify.test({ command: "npm test", mutants: true });',
  "// -> { ok: true, affected: {...}, mutants: { killed: 14, survived: 1, survivors: [{ path, line, mutation }] } }",
  "",
  "// 4d. Dynamic trace() / trace.diff & Adversarial fc (`fast-check`), Decimal, probe.fuzz & verify.perturb",
  "// Rule: use trace()/trace.diff when you have a failing input; use fc/Decimal/probe.fuzz/verify.perturb when checking invariants!",
  'const tr   = await trace({ run: "node --test tests/pricing.test.mjs", focus: "src/orders/pricing.ts" });',
  'const tdf  = await trace.diff(tr, p, { focus: "src/orders/pricing.ts" }); // compares command / TraceResult vs Patch / @lab / command for N+1 spikes & newlyDead',
  "// Property-based shrinking with fast-check (`fc`) + exact base-10 arithmetic (`Decimal`) for money/scaling invariants:",
  "fc.assert(fc.property(fc.integer({ min: 0, max: 1_000_000 }), fc.integer({ min: 0, max: 10_000 }), (cents, bps) => {",
  "  const exact = new Decimal(cents).mul(10_000 - bps).div(10_000).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber();",
  "  return applyDiscount(cents, bps) === exact;",
  "}));",
  "// Automated adversarial perturbation packs (Decimal-Midpoint scalar & options-object, Crash-Reopen, Changed-Line Mutants):",
  'const fuzzed = await probe.fuzz("src/orders/pricing.ts::applyDiscount", [fc.integer({ min: 0, max: 100_000 }), fc.integer({ min: 0, max: 10_000 })], ([c, b], out) => out >= 0 && out <= c);',
  'const splitW = await probe.disagree(modelA, modelB, rowsOrFcArb); // returns exact disagreement witnesses (with .witnesses.sql("SELECT ...")) across competing models, functions, or ?rev=HEAD imports',
  'const pert   = await verify.perturb({ files: ["src/orders/pricing.ts"], sweeps: ["decimal", "reopen", "mutants"], test: "node --test tests/pricing.test.mjs" });',
  'const pros   = await verify.prosecute({ faults: [{ id: "drop-guard", file: "src/sync.ts", match: "if (aborted) return;", replace: "" }], suites: "npm test" }); // raw-byte SHA256-restored fault kill check (0 redaction corruption, refuses 0-test vacuous filters)',
  'const jrny   = await verify.journey({ setup: () => ({ acct: "A" }), action: () => runTwoLegSync(), interrupt: ({ state }) => { state.acct = "B"; }, assert: ({ state, requestsAfterInterrupt }) => requestsAfterInterrupt.every((r) => r.headers["x-acct"] === state.acct) });',
  "",
  "// =============================================================================",
  "// 5. LIVE CHROMIUM (ego.* + page.audit()/page.styles()), VISUAL QA & WEB",
  "// =============================================================================",
  "// 5a. ego.run(jsBodyString, opts): jsBody runs inside `async (task, page) => { <jsBody> }`.",
  "// Auto-wrapped `page` includes:",
  "//   - await page.setViewport({ width, height }) -> responsive/mobile viewport emulation (also setViewportSize)",
  "//   - await page.audit(opts?)            -> single-call CSS --tokens, interactive @eN refs, rects, layoutCollisions, consoleErrors, failedRequests (+ optional viewports:[...])",
  "//   - await page.styles(sel, props?, o?) -> { matched, rect, styles, hidden } (or array with { all: true })",
  "//   - await page.fill(sel, val)          -> rerender-safe (survives full-DOM rerenders and element detachment)",
  "const js = r'''",
  "await page.setViewport({ width: 390, height: 844 }); // optional mobile viewport for sticky-footer occlusion checks",
  'await page.goto("http://127.0.0.1:4173/settings", { waitUntil: "networkidle" });',
  'await page.fill(\'input[name="workspaceName"]\', "Acme Corp");',
  'await page.click(\'button[data-tab="billing"]\');',
  'const audit = await page.audit({ checkLayout: true, viewports: [{ width: 1280, height: 800, name: "desktop" }, { width: 390, height: 844, name: "mobile" }] });',
  'const card  = await page.styles(".settings-card", ["borderRadius", "padding", "backgroundColor"]);',
  "return { audit, card };",
  "''';",
  "const ui = await ego.run(js, { screenshot: true });",
  "// -> {",
  "//   ok: true,",
  "//   value: {",
  "//     audit: {",
  '//       ok: true, url: "http://127.0.0.1:4173/settings", title: "Workspace Settings",',
  "//       viewport: { width: 1280, height: 800 },",
  '//       tokens: { "--radius-card": "18px", "--bg-surface": "#ffffff" },',
  '//       elements: [{ ref: "@e1", tag: "input", type: "text", name: "workspaceName", value: "Acme Corp", visible: true, rect: { x, y, width, height, right, bottom } }],',
  "//       elementCount: 12, layoutCollisions: [], collisionCount: 0, activeElement: { tag: 'button', ... },",
  "//       consoleErrors: [], failedRequests: [], pageErrors: [],",
  "//     },",
  "//     card: {",
  "//       matched: true, hidden: false,",
  "//       rect: { x: 24, y: 80, width: 420, height: 310, top: 80, left: 24, right: 444, bottom: 390 },",
  '//       styles: { borderRadius: "18px", padding: "20px", backgroundColor: "rgb(255, 255, 255)" },',
  "//     },",
  "//   },",
  "//   consoleErrors: [], failedRequests: [],",
  '//   image: { forwarded: true, mimeType: "image/png", path: "/tmp/..." }, // inline PNG delivered automatically!',
  "// }",
  "",
  "// 5b. Stateful @eN interaction, rerender-safe sequences & visual regression",
  "// Isolated named tabs (never clobbers __managed[0]; skips reload when already on URL; scopes @eN refs to state.tabs[name].refs):",
  'const appTab = ego.tab("app");',
  'const nav = await appTab.goto("http://127.0.0.1:4173/settings"); // -> { ok, tab: "app", url, title, reused } (pass { force: true } to force reload)',
  'const tabSnap = await appTab.snapshot(); await appTab.act("@e1", "click");',
  'const tabEval = await appTab.eval(() => document.title); // browser DOM (page.evaluate); use appTab.run("await page.waitForSelector(...)") for Node Playwright',
  'const tabAud = await appTab.audit({ checkLayout: true, screenshot: true });',
  "// Typed closure ego.run(async (page, task, d) => ...) + isolated workspace spaces & React controlled inputs:",
  "const closureRes = await ego.run(",
  "  async (page, task, d) => {",
  "    await page.goto(d.url, { waitUntil: \"networkidle\" });",
  "    return { title: await page.title(), spaceId: task.spaceId };",
  "  },",
  '  { data: { url: "http://127.0.0.1:4173/settings" } },',
  ");",
  "// ego.space(name).tab(tab).fillReact(): uses native HTMLInputElement prototype setter + _valueTracker + bubbling input/change events:",
  'await ego.space("ops").tab("portal").fillReact(\'input[name="email"]\', "ops@example.com");',
  'const snap = await ego.snapshot({ url: "http://127.0.0.1:4173" }); // redacts password & sensitive inputs as "[REDACTED]"',
  '// -> { ok: true, url, title, count: 12, elements: [{ ref: "@e1", tag: "input", name: "workspaceName", value: "..." }], refs: { "@e1": { ... } }, snapshot: "..." }',
  'await ego.act("@e1", "click");',
  'await ego.act("@e2", { fill: "Acme Corp" }, { screenshot: true });',
  'const seq  = await ego.actSequence([{ selector: \'input[name="workspaceName"]\', action: "fill", value: "Acme Corp" }, { selector: \'button[type="submit"]\', action: "click" }]);',
  'const insp = await ego.inspect({ url: "http://127.0.0.1:4173", selectors: [".card"], styles: ["borderRadius", "gap"], checkLayout: true });',
  'const vd   = await ego.visualDiff({ url: "http://127.0.0.1:4173", viewports: [{ width: 1280, height: 800 }, { width: 390, height: 844 }] });',
  '// -> { ok: true, diffRatio: 0.012, changedPixelCount: 1420, totalPixels: 1024000, changedClusters: [{ rect, source: "src/WorkspaceSettingsPanel.tsx:48" }], image: { forwarded: true } }',
  'const anim = await ego.captureStrip({ url: "http://127.0.0.1:4173", action: { click: "#open" }, framesMs: [0, 80, 160, 320] });',
  'const base = await ego.baselineLock("http://127.0.0.1:4173");',
  'const vcmp = await visual.compare({ urls: [{ label: "A", url: "http://127.0.0.1:4173" }, { label: "B", url: "http://127.0.0.1:4174" }] });',
  "",
  "// 5c. Parallel web research, primary-source cache & System One semantic triage",
  'const { ws, sem, xh, libDocs } = await all({',
  '  ws:      tools.web_search({ query: "spec", lane: "web", freshness: "all" }),      // -> { status, results: [{ title, url, snippet, date }], complete }',
  '  sem:     tools.web_search({ query: "spec", lane: "semantic", freshness: "year" }),',
  '  xh:      tools.web_search({ query: "spec", lane: "x", freshness: "month" }),',
  '  libDocs: tools.context7({ library: "vitest", query: "workspace config" }),',
  "}, { settle: true });",
  'const wf = await tools.web_fetch({ urls: [ws.value.results[0].url], focus: "endpoints" });',
  "// -> { status, text, pages: [{ url, status: 200, cachePath: '.cache/web/...', title, error? }] }",
  'const rawPage = await fs.read(wf.pages[0].cachePath);               // inspect verbatim cached primary source',
  'const kept    = await s1.filter(items, "Directly defines production retry backoff limits");',
  'const ranked  = await s1.rank(items, "Authoritative current spec for token TTL", { topK: 5 });',
  "// -> [{ item, score: 0.94, index: 2 }, ...] (auto-falls back to local scoring if classifier is unconfigured)",
  'const judge   = await s1.bool(excerpt, "Requires strict monotonic timestamps?"); // -> { answer: true, probability: 0.96 }',
  "",
  "// =============================================================================",
  "// 6. SHELL, FRAMES, SPILLS, BACKGROUND JOBS & SESSION FORENSICS",
  "// =============================================================================",
  "// 6a. Shell & background job barriers (chain checks with &&; pass cwd including ~/... instead of cd ../wt; never wait:0 or sleep loops)",
  'const testRun = await tools.bash({ command: "npm --prefix extensions/guidepin test && npm --prefix extensions/shell test", cwd: "." });',
  '// shorthand: sh("npm test") -> { exitCode: 0, output: "...", status: "completed", isError: false }',
  'const srv     = await tools.bash({ command: "npm run dev -- --port 4173", background: true, cwd: "." }); // background:true + wait:60 honors 60s soft-wait before job-N',
  '// -> { jobId: "job-1", status: "running", logPath: "/tmp/.../run-1.log" }',
  'const ready   = await jobs(srv.jobId, { wait: 60, delta: true, untilMatch: "Listening|Local:|FAIL|ERROR" });',
  "// -> wakes immediately when regex matches; delta:true returns only unread lines since last poll",
  'const barrier = await jobs(["job-1", "job-2"], { mode: "all", wait: 180 }); // mode: "all" | "any"',
  'await jobs(srv.jobId, { signal: "term" }); // clean process-group shutdown',
  "",
  "// 6b. Universal FrameStore & auto-spill to ev_xxx (>32 KB in V8 REPL; >42 KB (~10.5K-tok) outer cap < 48.8 KB ACP cap)",
  'const lastBash  = await frames.last("bash");                        // retrieves last bash result (even failed!) without re-running',
  'const bashSlice = await frames.slice("last:bash", 1, 80);           // bounded line range from captured frame',
  'const foundAny  = await frames.search("FAIL|Error:");               // 1-arg FTS5 cross-frame search across session+parent (2-arg (id, pat) still works)',
  'await frames.pipe("last:bash", "tmp/last-test.log");                // zero-copy pipe frame to workspace file (secret-path guarded)',
  'const allFrames = await frames.list();                              // list all captured tool frames & ev_xxx spills in session',
  'const sec       = await spill.slice("ev_xxx", "output", 1, 80);     // slice unescaped 1..N lines of a string field or named section',
  'const field     = await spill.get("ev_xxx", "hits[0..4].path");     // JSONPath-lite lookup (pass { raw: true } or { maxBytes } for >32KB strings)',
  'const found     = await spill.search("ev_xxx", "ERR_MODULE_NOT_FOUND", { field: "output" }); // auto-splits multi-line command .output',
  'const bundled   = await spill.bundle("Audit", ["last:bash", "ev_xxx"]);',
  "",
  "// 6c. Session transcript forensics & architectural intent provenance (zero manual JSONL walkers)",
  'const recent = await sessions.list({ limit: 10 });                  // { ok: true, rootDir, totalFound, sessions: [{ id, path, cwd, mtimeMs, sizeBytes }] }',
  'const active = await sessions.live();                               // currently running sessions',
  'const digest = await sessions.digest(recent.sessions[0].path);      // { turns, toolCalls, toolCounts, errorCount, nonZeroExitCount, errorsPreview }',
  'const errs   = await sessions.errors(recent.sessions[0].path);      // { ok: true, totalErrors, errors: [{ line, turn, toolName, isError, exitCode?, snippet }] }',
  'const turns  = await sessions.turns(recent.sessions[0].path, { includeThinking: true, limit: 20 });',
  'const why    = await intent.why("src/tools/edit.ts::execute");      // commit + ADR rationale for symbol or file',
  "",
  "",
  "// 6d. END-TO-END COMPOSITE RECIPES (executed multi-tool compositions)",
  "// Recipe A: Sibling TSX refactor -> atomic edit -> LSP check -> live Chromium audit + screenshot",
  "async function recipeTsxUiRefactor() {",
  '  const [sym, nb, peers] = await all([',
  '    read("src/components/WorkspaceSettingsPanel.tsx::WorkspaceSettingsPanel"),',
  '    refs("src/components/WorkspaceSettingsPanel.tsx::WorkspaceSettingsPanel"),',
  '    refs("src/components/WorkspaceSettingsPanel.tsx", { view: "compare" }),',
  "  ]);",
  "  await edit(r'''",
  "[src/components/WorkspaceSettingsPanel.tsx#A1B2C3D4]",
  "REPLACE MATCH:",
  "   const [draftName, setDraftName] = useState(initialName);",
  "-  useEffect(() => { setDraftName(initialName); }, [initialName]);",
  "+  const [prevName, setPrevName] = useState(initialName);",
  "+  if (prevName !== initialName) { setPrevName(initialName); setDraftName(initialName); }",
  "",
  "[src/styles/tokens.css#E5F60718]",
  "REPLACE MATCH:",
  "-  --radius-card: 12px;",
  "+  --radius-card: 18px;",
  "''');",
  '  const types = await lsp_validate(["src/components/WorkspaceSettingsPanel.tsx"]);',
  "  const live = await ego.run(r'''",
  '    await page.goto("http://127.0.0.1:4173/settings", { waitUntil: "networkidle" });',
  '    await page.fill(\'input[name="workspaceName"]\', "Acme Corp");',
  "    const audit = await page.audit({ checkLayout: true });",
  '    const card  = await page.styles(".settings-card", ["borderRadius", "padding"]);',
  "    return { collisions: audit.collisionCount, errors: audit.consoleErrors, radius: card.styles.borderRadius };",
  "  ''', { screenshot: true });",
  "  return { peers: peers.comparison?.outliers ?? [], typesClean: types.clean, typeErrors: types.errors, live: live.value };",
  "}",
  "",
  "// Recipe B: 1-2 turn Knowledge Vault ADR supersession & catalog negative-proof audit",
  "async function recipeVaultClosureAudit() {",
  "  const [main, catNeg] = await all([",
  '    docs_search({ queries: ["RFC-204 token TTL", "incident response SLA", "webhook v1 deprecation"], glob: "!catalog/**", limit: 30 }),',
  '    docs_search({ query: "webhook-signing-v1", glob: "catalog/**" }),',
  "  ]);",
  "  const activeHits = main.hits.filter((h) => h.current !== false && !h.superseded);",
  "  const superseded = main.hits.filter((h) => h.superseded).map((h) => ({ path: h.path, supersededBy: h.supersededBy, closureVia: h.closureVia }));",
  '  const [sections, stats] = await all([read(activeHits.map((h) => h.read_selector)), fs.statBatch(activeHits.map((h) => h.path))]);',
  "  return {",
  "    closureComplete: main.closureComplete,",
  "    catalogAbsenceProved: catNeg.hits.length === 0 && catNeg.corpus?.exhaustiveLiteralZero === true,",
  "    catalogDocsChecked: catNeg.corpus?.totalDocsInScope ?? 0,",
  "    superseded, missingCited: stats.filter((s) => !s.exists).map((s) => s.path), activeCount: sections.files.length,",
  "  };",
  "}",
  "",
  "// Recipe C: Locked-test bugfix + fail-on-HEAD proof + in-place edit + disk graduation",
  "async function recipeLockedTestGraduation() {",
  "  const spec = r'''",
  '    import { describe, it, expect, vi } from "vitest";',
  '    import { loadOrder } from "./order-store";',
  '    describe("loadOrder", () => {',
  '      it("keeps localStorage fallback when callback returns undefined", () => {',
  '        localStorage.setItem("ord", "persisted-42");',
  '        expect(loadOrder({ getLocalOrder: vi.fn(() => undefined) })).toBe("persisted-42");',
  "      });",
  "    });",
  "  ''';",
  '  const baseCheck = await probe.test(spec, { id: "order-fallback", near: "src/order-store.ts", baseDiff: true });',
  '  // baseCheck.head?.passed === false && baseCheck.worktree.passed === true (aliases: basePassed / worktreePassed)',
  '  const promoted = await probe.promote("order-fallback", "specs/order-store.spec.ts");',
  "  return { headPassed: baseCheck.head?.passed, worktreePassed: baseCheck.worktree.passed, promoted };",
  "}",
  "",
  "// Recipe D: Cross-worktree dev server + event-driven job wake + frame search + clean shutdown",
  "async function recipeWorktreeLiveServer(wtDir: string) {",
  '  const srv = await tools.bash({ command: "npm run dev -- --port 4173", background: true, cwd: wtDir });',
  '  const ready = await jobs(srv.jobId, { wait: 60, delta: true, untilMatch: "Local:|Listening|EADDRINUSE|ERROR" });',
  '  const check = await ego.run("await page.goto(\'http://127.0.0.1:4173\'); return await page.audit();", { screenshot: true });',
  '  await jobs(srv.jobId, { signal: "term" });',
  '  const errs = await frames.search("last:bash", "ERROR|FAIL");',
  "  return { ready: ready.status, collisions: check.value?.collisionCount ?? 0, serverErrs: errs.matches?.length ?? 0 };",
  "}",
  "",
  "// Recipe E: In-REPL Multi-Mind Dialectical Council (`council.spar` / `council.poke`) -> Same-Cell CoW Shootout & Perturbation",
  "async function recipeCouncilToRealityProof() {",
  '  const dump = await read("logs/events.jsonl"); // dump.columns & dump.schema expose exact column names immediately (0 SQL guessing!)',
  '  const c = await council.spar("Design resumable chunked upload pipeline", { myHypothesis: "Thesis: chunk manifest + SHA-256 offset resume; Assumptions: single node disk; Doubt: orphan temp files & retry races.", context: `columns=${dump.columns.join(",")}` });',
  '  const sq = await council.poke(c.id, "Does an interrupted upload leave orphan chunks or corrupt retry offsets?");',
  '  const pert = await verify.perturb({ files: ["src/uploader.ts"], sweeps: ["decimal", "reopen", "mutants"], test: "npm test" });',
  "  return { sparId: c.id, columns: dump.columns, perturbed: pert };",
  "}",
  "",
  "// =============================================================================",
  "// 7. DEEP DOMAIN PLAYBOOKS (logical jeito:playbooks URIs — read from any cwd)",
  "// =============================================================================",
  '// read("jeito:playbooks/code-and-debugging.md")',
  '// read("jeito:playbooks/browser-and-ui.md")',
  '// read("jeito:playbooks/research-and-vaults.md")',
  '// read("jeito:playbooks/shell-frames-and-teams.md")',
  "```",
].join("\n");

export const DELTA_TEXTBOOK_LINE =
  "// Delta provenance & threads (active): delta.{status,blame,notes,noteAdd,why,search,show,tree,send,fork,merge,aliasCommit}.";

export const EGO_STANDALONE_NOTE = [
  "// Live Chromium QA (ego.*): optional — install ego-browser (see docs/recommendations.md)",
  "// to enable page.audit(), page.styles(), visualDiff, and captureStrip.",
].join("\n");

export const NON_JS_BROWSER_POINTER = [
  "// Browser / React / Chromium QA (ego.*): omitted for this non-JS workspace —",
  '// pull read("jeito:playbooks/browser-and-ui.md") if a web UI task arises.',
].join("\n");

export interface WorkspaceStackContext {
  cwd: string;
  hasJsTs: boolean;
  hasRust: boolean;
  hasGo: boolean;
  hasPython: boolean;
  hasEgo: boolean;
  hasDocsVault: boolean;
  profile: "js-ts" | "rust" | "go" | "python" | "mixed";
}

const JS_TS_MANIFESTS = [
  "package.json",
  "tsconfig.json",
  "jsconfig.json",
  "deno.json",
  "deno.jsonc",
  "bun.lock",
  "bun.lockb",
];
const PYTHON_MANIFESTS = [
  "pyproject.toml",
  "requirements.txt",
  "setup.py",
  "setup.cfg",
  "Pipfile",
  "poetry.lock",
  ".venv",
];

function safeReaddirBounded(dir: string, cap = 64): string[] {
  try {
    const entries = readdirSync(dir);
    return entries.length > cap ? entries.slice(0, cap) : entries;
  } catch {
    return [];
  }
}

/** Fast pure-FS (<=1ms, 0 subprocesses) workspace ecosystem detection. */
export function detectWorkspaceStackSync(
  cwd?: string,
  opts: { egoActive?: boolean } = {},
): WorkspaceStackContext {
  const dir = resolve(cwd || process.cwd());
  let hasJsTs = JS_TS_MANIFESTS.some((f) => existsSync(join(dir, f)));
  const hasRust = existsSync(join(dir, "Cargo.toml"));
  const hasGo = existsSync(join(dir, "go.mod"));
  let hasPython = PYTHON_MANIFESTS.some((f) => existsSync(join(dir, f)));
  let mdCount = 0;
  let docsDirExists = false;
  try {
    const docsPath = join(dir, "docs");
    docsDirExists = existsSync(docsPath) && statSync(docsPath).isDirectory();
  } catch {}

  const topEntries = safeReaddirBounded(dir, 64);
  for (const name of topEntries) {
    if (!hasJsTs && /\.(?:[cm]?ts|tsx)$/i.test(name)) hasJsTs = true;
    if (!hasPython && /\.py$/i.test(name)) hasPython = true;
    if (/\.mdx?$/i.test(name)) mdCount += 1;
  }
  if (!hasJsTs && existsSync(join(dir, "src"))) {
    for (const name of safeReaddirBounded(join(dir, "src"), 48)) {
      if (/\.(?:[cm]?ts|tsx)$/i.test(name)) {
        hasJsTs = true;
        break;
      }
    }
  }
  if (!docsDirExists && mdCount < 10) {
    for (const sub of ["doc", "rfc", "rfcs", "adr", "adrs", "notes"]) {
      const subPath = join(dir, sub);
      if (existsSync(subPath)) {
        for (const name of safeReaddirBounded(subPath, 32)) {
          if (/\.mdx?$/i.test(name)) mdCount += 1;
        }
        if (mdCount >= 10) break;
      }
    }
  }

  const hasDocsVault = docsDirExists || mdCount >= 10;
  const hasEgo = typeof opts.egoActive === "boolean" ? opts.egoActive : Boolean(detectEgoBrowserBin());

  let profile: WorkspaceStackContext["profile"];
  if (hasJsTs) {
    profile = "js-ts";
  } else if (hasRust && !hasGo && !hasPython) {
    profile = "rust";
  } else if (hasGo && !hasRust && !hasPython) {
    profile = "go";
  } else if (hasPython && !hasRust && !hasGo) {
    profile = "python";
  } else {
    profile = "mixed";
  }

  return { cwd: dir, hasJsTs, hasRust, hasGo, hasPython, hasEgo, hasDocsVault, profile };
}

function isPureNonJsWorkspace(stack: WorkspaceStackContext): boolean {
  return !stack.hasJsTs && (stack.hasRust || stack.hasGo || stack.hasPython);
}

let activeWorkspaceStackContext: WorkspaceStackContext | null = null;

export function setActiveWorkspaceStackContext(
  ctxOrCwd: WorkspaceStackContext | string | null,
  opts?: { egoActive?: boolean },
): WorkspaceStackContext | null {
  if (ctxOrCwd === null) {
    activeWorkspaceStackContext = null;
    return null;
  }
  activeWorkspaceStackContext =
    typeof ctxOrCwd === "string" ? detectWorkspaceStackSync(ctxOrCwd, opts) : ctxOrCwd;
  return activeWorkspaceStackContext;
}

export function getActiveWorkspaceStackContext(): WorkspaceStackContext | null {
  return activeWorkspaceStackContext;
}

function buildNonJsCodemodeTextbook(stack: WorkspaceStackContext): string {
  const stackTags = [
    stack.hasRust ? "Rust" : null,
    stack.hasGo ? "Go" : null,
    stack.hasPython ? "Python" : null,
  ].filter((x): x is string => Boolean(x));
  const headingTag = stackTags.length > 0 ? stackTags.join("+") : "Polyglot";
  const ex = stack.hasGo && !stack.hasRust
    ? {
        file: "pkg/core/engine.go",
        sym: "Engine",
        glob: "**/*.go",
        manifest: "go.mod",
        testCmd: "go test ./...",
        root: "cmd/run.go::run",
        rootSlice: "cmd/run.go:1..60",
        dir: "pkg/core/",
        srvCmd: "go run ./cmd/server --port 4173",
        lib: "cobra",
        libQuery: "subcommand flags",
      }
    : stack.hasPython && !stack.hasRust
      ? {
          file: "app/core.py",
          sym: "dispatch",
          glob: "**/*.py",
          manifest: "pyproject.toml",
          testCmd: "pytest -q",
          root: "app/cli.py::main",
          rootSlice: "app/cli.py:1..60",
          dir: "app/",
          srvCmd: "uvicorn app.server:app --port 4173",
          lib: "pydantic",
          libQuery: "model_validate",
        }
      : {
          file: "src/core/engine.rs",
          sym: "Engine",
          glob: "**/*.rs",
          manifest: "Cargo.toml",
          testCmd: "cargo test",
          root: "src/main.rs::run",
          rootSlice: "src/main.rs:1..60",
          dir: "src/core/",
          srvCmd: "./target/debug/server --port 4173",
          lib: "clap",
          libQuery: "subcommand",
        };
  const lines: string[] = [
    `## jeito Codemode Quick Reference (${headingTag} Workspace)`,
    "```ts",
    "// =============================================================================",
    "// 1. UNIVERSAL CODEMODE CORE (Persistent Node 24 V8 REPL + Python 3 Runtime)",
    "// =============================================================================",
    "// Default runtime: persistent Node 24 V8 REPL (`interpreter: \"v8\"`, live `[heap:]` across turns, `r'''...'''` raw strings,",
    "// ambient `path`/`join`/`resolve`/`os`/`tmpdir`/`crypto`/`assert`/`readFileSync`, `// @patch cm-N:A..B`, `{{@<ns>:<selector>}}`).",
    "// Zero-wall memory: `last.<tool>`, `last.all(\"read\")`, `$frame(\"sa:scout\")`, `await $last`, `store(k, v)` / `load(k)`, `shape(obj)`, `pack(obj, 8000)`.",
    `const { hits, callers } = await batch({ hits: grep("handleRequest"), callers: refs("${ex.file}::${ex.sym}") });`,
    `const settled = await all({ a: read("${ex.rootSlice}"), b: read("missing.txt") }, { settle: true });`,
    `const { entries } = await find("${ex.glob}"); const tree = await ls(".", { view: "tree", depth: 2 });`,
    `const raw = await fs.read("${ex.manifest}"); const stats = await fs.statBatch(["${ex.manifest}", "${ex.file}"]);`,
    'const upd = await fs.updateJson("state.json", (doc) => { doc.ok = true; }); // atomic write + leaf changes + #HASH',
    'const errs = await fs.readLines("logs/app.log", { tail: 20, grep: "ERROR" }); // or fs.readJsonl("runs/out.jsonl", { tail: 5 })',
    'const tmpOut = await fs.withTempDir(async (dir) => { await fs.write(join(dir, "in.txt"), "ok"); return dir; });',
    "",
    "// =============================================================================",
    "// 2. CODE GRAPH, ATOMIC EDITS, SQL/HTML/CONFIG & CO-W SANDBOX (@lab)",
    "// =============================================================================",
    `const sym = await read("${ex.file}::${ex.sym}"); // ::Symbol body + [Connected] 1-hop types/callers + #HASH`,
    `const sliced = await read({ path: "${ex.file}", grep: "Config|shutdown", context: 3 }); // #HASH pre-edit windows`,
    `const nb = await refs("${ex.file}::${ex.sym}");  // callers + [caller#HASH] windows + dir topology refs("${ex.dir}") + clue refs("how shutdown drains")`,
    `const g = await grep("shutdown", { glob: "${ex.glob}" }); // exact/regex or output: "ranked" conceptual discovery`,
    `await edit(r'''\n[${ex.file}#A1B2C3D4]\nREPLACE MATCH:\n-  old_call()\n+  new_call()\n''', "auto"); // or RESUME patch_draft_N on partial failure`,
    'const types = await lsp_validate({});                 // diff-scoped type/compiler check (Rust cargo check, Python, Go, TS)',
    'const seams = await diff({ view: "seams" });          // or diff({ view: "impact" }) · git.{status,diff,log,show,blame} · gh.{pr,checks}',
    "// Relational SQL over JSONL/CSV/SQLite/code graphs, HTML DOM tables, and comment-preserving YAML/TOML/JSONC:",
    'const dump    = await read("logs/events.jsonl"); // dump.columns & dump.schema self-disclose exact column names!',
    'const failing = dump.sql("SELECT id, status FROM t WHERE status = \'error\' LIMIT 10");',
    'const tables  = html(await (await fetch(url)).text()).tables(); // or last.web_fetch.tables() / .jsonLd()',
    'const cfg     = (await read("config.toml")).toml();             // .yaml() and .jsonc() preserve comments on save',
    "// In-REPL Multi-Mind Council (`council.spar` / `council.poke`) + CoW multi-branch shootouts (`@lab:a` vs `@lab:b`, `tx.fork`, `lab.compare`):",
    'const c       = await council.spar("Architecture / concurrency / migration fork", { myHypothesis: "Thesis: ...; Assumptions: ...; Top doubt: ...", context: "constraints..." });',
    'const poked   = await council.poke(c.id, "Walk one hostile legacy-artifact / race / partition-boundary sequence through that HOW");',
    `const labCmp  = await lab.compare(["a", "b"], { test: "${ex.testCmd}", lsp: true }); // or tx.fork({ planA, planB }, { test: "${ex.testCmd}" })`,
    `const culprit = await lab.bisect({ good: "HEAD", bad: "current", check: "${ex.testCmd}" }); // await lab.promote({ branch: "a" }) to land`,
    "",
  ];

  lines.push(
    "// =============================================================================",
    `// 3. ${headingTag.toUpperCase()} NATIVE CODEMODE RECIPES`,
    "// =============================================================================",
  );

  if (stack.hasRust) {
    lines.push(
      "// 3a. Rust: 1-turn black-box CLI/binary test matrix in V8 (no throwaway shell scripts)",
      'const build = await sh("cargo build");',
      "if (build.exitCode === 0) {",
      "  const matrix = await fs.withTempDir(async (dir) => {",
      '    const cases = [["--help"], ["--format", "invalid"], ["--input", join(dir, "empty.json")]];',
      "    const results = [];",
      "    for (const args of cases) {",
      '      const r = await sh(`./target/debug/my-cli ${args.map((a) => JSON.stringify(a)).join(" ")}`);',
      "      results.push({ args, exitCode: r.exitCode, out: r.output.slice(0, 240) });",
      "    }",
      "    return results;",
      "  });",
      "}",
      "// Inspect installed crate versions/paths via cargo metadata before writing custom library workarounds:",
      "const meta = await sh.json`cargo metadata --format-version 1`;",
      'const cratePkg = meta.packages.find((p) => p.name === "clap"); // read crate source/examples at dirname(cratePkg.manifest_path)',
      "// Architecture-order reading + verification: read(\"src/main.rs:skeleton\"), refs(\"src/\"), sh(\"cargo test\"), lsp_validate({}).",
      "",
    );
  }

  if (stack.hasGo) {
    lines.push(
      "// 3b. Go: Architecture-order package/caller mapping + 1-turn black-box binary & race matrix",
      'const [rootSym, pkgTopo] = await all([read("cmd/run.go::run"), refs("pkg/core/")]);',
      'const raceRun = await sh("go test -race -count=1 ./...");',
      "// Slice structured `go test -json ./...` failures directly in V8:",
      'const jsonRun = await sh("go test -json ./...");',
      'const failedTests = jsonRun.output.split("\\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((e) => e?.Action === "fail" && e?.Test);',
      "// Black-box CLI/HTTP probe matrix against compiled binary in a temp dir:",
      'const binCheck = await fs.withTempDir(async (dir) => { await sh(`go build -o ${join(dir, "app")} ./cmd/...`); return await sh(`${join(dir, "app")} --help`); });',
      "",
    );
  }

  if (stack.hasPython) {
    lines.push(
      '// 3c. Python: 1-turn live library & module probing via interpreter: "python3" (auto-uses ./.venv, ambient `jeito.*` / `import jeito`)',
      "// Probe installed libraries (e.g. pydantic, starlette, httpx, urllib.parse) or project code directly with 0 throwaway repo files:",
      "//   codemode({ interpreter: \"python3\", code: `",
      "//     from decimal import Decimal",
      "//     import urllib.parse",
      "//     from app.core import parse_payload",
      "//     samples = ['', 'https://example.com/a%20b?x=1&x=2']",
      "//     results = [(s, urllib.parse.parse_qs(urllib.parse.urlsplit(s).query)) for s in samples]",
      "//     jeito.store('probe_results', results)",
      "//     print(results)",
      "//   ` })",
      "// Fail-on-HEAD regression proof (auto-falls back to stdlib `python3 -m unittest` when pytest is absent):",
      'const pyBase = await probe.test({ path: "tests/test_app.py", baseDiff: true });',
      "",
    );
  }

  lines.push(
    "// =============================================================================",
    "// 4. WEB RESEARCH, DOCS, SHELL JOBS, FRAMES & DELEGATION",
    "// =============================================================================",
    `const { web, docs } = await all({ web: tools.web_search({ query: "library api", lane: "web", freshness: "year" }), docs: tools.context7({ library: "${ex.lib}", query: "${ex.libQuery}" }) }, { settle: true });`,
    'const wf = await tools.web_fetch({ urls: [topUrl], focus: "endpoints, limits" }); // lossless cache at wf.pages[0].cachePath + .tables()/.jsonLd()',
  );

  if (stack.hasDocsVault) {
    lines.push(
      "// Knowledge vault ADR/RFC supersession closure (preserve closureComplete, supersededBy, conflicts, corpus.exhaustiveLiteralZero):",
      'const claims = await docs_search({ queries: ["policy", "SLA"], glob: "!archive/**", view: "claims", limit: 25 });',
      'const activeDocs = await read(claims.hits.filter((h) => h.current !== false && !h.superseded).map((h) => h.read_selector));',
    );
  } else {
    lines.push(
      'const docsHits = await docs_search({ query: "architecture", view: "claims" }); // preserves supersededBy & exhaustiveLiteralZero',
    );
  }

  lines.push(
    `const srv = await tools.bash({ command: "${ex.srvCmd}", background: true });`,
    'const ready = await jobs(srv.jobId, { wait: 60, delta: true, untilMatch: "Listening|ERROR|FAIL" }); await jobs(srv.jobId, { signal: "term" });',
    'const lastBash = await frames.last("bash"); const found = await frames.search("FAIL|Error:"); const sec = await spill.slice("ev_xxx", "output", 1, 80);',
    `const recent = await sessions.list({ limit: 5 }); const why = await intent.why("${ex.root}");`,
    "// Quiet @ping delegation & zero-copy piping: subagent({ name: 'audit', delivery: 'ping', attach: ['prompt:last', 'diff:HEAD'], task: '...' })",
    "",
    NON_JS_BROWSER_POINTER,
    "",
    "// =============================================================================",
    "// 5. PULL-UP DEEP PLAYBOOKS (logical jeito:playbooks URIs — read from any cwd)",
    "// =============================================================================",
    '// read("jeito:playbooks/code-and-debugging.md")',
    '// read("jeito:playbooks/browser-and-ui.md")',
    '// read("jeito:playbooks/research-and-vaults.md")',
    '// read("jeito:playbooks/shell-frames-and-teams.md")',
    "```",
  );

  return lines.join("\n");
}

const EGO_SECTION_START_MARKER = "// 5a. ego.run(jsBodyString, opts):";
const EGO_SECTION_END_MARKER = "\n\n// 5c. Parallel web research, primary-source cache & System One semantic triage";

function applyStandaloneEgoGating(textbook: string): string {
  const start = textbook.indexOf(EGO_SECTION_START_MARKER);
  const end = start >= 0 ? textbook.indexOf(EGO_SECTION_END_MARKER, start) : -1;
  if (start < 0 || end < 0) return textbook;
  return (
    textbook.slice(0, start)
    + EGO_STANDALONE_NOTE
    + textbook.slice(end)
  ).replace(
    "// 5. LIVE CHROMIUM (ego.* + page.audit()/page.styles()), VISUAL QA & WEB",
    "// 5. WEB RESEARCH, SYSTEM ONE TRIAGE & OPTIONAL LIVE CHROMIUM (ego.*)",
  );
}

/** Pure-FS 0-subprocess check for whether Zed Delta is active in the current workspace. */
export function isDeltaWorkspaceActiveSync(cwd?: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (String(env.DELTA_CURRENT_THREAD_ID ?? "").trim()) return true;
  try {
    let cur = resolve(cwd || process.cwd());
    for (let depth = 0; depth < 12; depth++) {
      const dotDelta = join(cur, ".delta");
      if (existsSync(dotDelta) && statSync(dotDelta).isDirectory()) return true;
      if (existsSync(join(cur, ".git"))) return false;
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  } catch {}
  return false;
}

export function buildCodemodeHeader(
  mode = process.env.JEITO_TEXTBOOK_MODE ?? "cards",
  opts: { deltaActive?: boolean; cwd?: string } = {},
): string {
  if (mode === "baseline") return BASELINE_HEADER;
  const deltaActive = typeof opts.deltaActive === "boolean" ? opts.deltaActive : isDeltaWorkspaceActiveSync(opts.cwd);
  return deltaActive ? CARDS_HEADER.replace("`store`,", "`delta`, `store`,") : CARDS_HEADER;
}

export function buildCodemodeTextbook(
  mode = process.env.JEITO_TEXTBOOK_MODE ?? "cards",
  opts: { deltaActive?: boolean; egoActive?: boolean; cwd?: string; stack?: WorkspaceStackContext } = {},
): string {
  if (mode === "baseline") return BASELINE_TEXTBOOK;
  const deltaActive = typeof opts.deltaActive === "boolean" ? opts.deltaActive : isDeltaWorkspaceActiveSync(opts.cwd);
  const stack: WorkspaceStackContext = opts.stack
    ? {
        ...opts.stack,
        ...(typeof opts.egoActive === "boolean" ? { hasEgo: opts.egoActive } : {}),
      }
    : opts.cwd
      ? detectWorkspaceStackSync(opts.cwd, { egoActive: opts.egoActive })
      : activeWorkspaceStackContext
        ? {
            ...activeWorkspaceStackContext,
            ...(typeof opts.egoActive === "boolean" ? { hasEgo: opts.egoActive } : {}),
          }
        : detectWorkspaceStackSync(process.cwd(), { egoActive: opts.egoActive });
  const base = isPureNonJsWorkspace(stack)
    ? buildNonJsCodemodeTextbook(stack)
    : stack.hasEgo
      ? CARDS_TEXTBOOK
      : applyStandaloneEgoGating(CARDS_TEXTBOOK);
  if (!deltaActive) return base;
  const fenceEnd = "\n```";
  return base.endsWith(fenceEnd)
    ? `${base.slice(0, -fenceEnd.length)}\n${DELTA_TEXTBOOK_LINE}${fenceEnd}`
    : `${base}\n${DELTA_TEXTBOOK_LINE}`;
}

/** Replace the embedded textbook section inside a formatted codemode tool description when session cwd changes stack. */
export function refreshCodemodeDescriptionForStack(
  description: string,
  stack: WorkspaceStackContext,
  opts: { mode?: string; deltaActive?: boolean } = {},
): string {
  const marker = "## jeito Codemode Quick Reference";
  const start = description.indexOf(marker);
  if (start < 0) return description;
  const endToken = "\n```\n\nShell continuation:";
  const endIdx = description.indexOf(endToken, start);
  if (endIdx < 0) return description;
  const nextTextbook = buildCodemodeTextbook(opts.mode, {
    cwd: stack.cwd,
    stack,
    deltaActive: opts.deltaActive,
  });
  return `${description.slice(0, start)}${nextTextbook}${description.slice(endIdx + "\n```".length)}`;
}

export const CODEMODE_HEADER_REPLACEMENT = CARDS_HEADER;
export const CODEMODE_MASTERY_TEXTBOOK = CARDS_TEXTBOOK;
