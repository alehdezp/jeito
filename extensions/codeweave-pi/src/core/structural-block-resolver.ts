import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { extname } from "node:path";
import type * as TypeScriptModule from "typescript";
import { callPiNav } from "./pi-nav-native.ts";
import { computeDigest, type SnapshotBlock } from "./snapshot-store.ts";
import { blankOutStringsAndComments } from "./source-mask.ts";


const JS_TS_AST_EXTENSIONS = new Set([".ts", ".mts", ".cts", ".tsx", ".js", ".mjs", ".cjs", ".jsx"]);
const requireTs = createRequire(import.meta.url);
let cachedTypeScript: typeof TypeScriptModule | null | undefined;
function loadTypeScript(): typeof TypeScriptModule | null {
  if (cachedTypeScript !== undefined) return cachedTypeScript;
  try {
    cachedTypeScript = requireTs("typescript") as typeof TypeScriptModule;
  } catch {
    cachedTypeScript = null;
  }
  return cachedTypeScript;
}

function unwrapTsExpression(ts: typeof TypeScriptModule, expr: TypeScriptModule.Expression): TypeScriptModule.Expression {
  let cur = expr;
  while (
    ts.isParenthesizedExpression(cur)
    || ts.isAsExpression(cur)
    || ts.isSatisfiesExpression(cur)
    || ts.isTypeAssertionExpression(cur)
    || ts.isNonNullExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function extractJsTsAstFallbackSymbols(
  sourceText: string,
  filePath: string,
  ext: string,
  isCoveredByAny: (lineNo: number) => boolean,
  isCoveredByNonContainer: (lineNo: number) => boolean,
): BlockSymbolInfo[] | undefined {
  const ts = loadTypeScript();
  if (!ts) return undefined;
  const scriptKind = ext === ".tsx"
    ? ts.ScriptKind.TSX
    : (ext === ".ts" || ext === ".mts" || ext === ".cts")
      ? ts.ScriptKind.TS
      : ts.ScriptKind.JSX;
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, scriptKind);
  const out: BlockSymbolInfo[] = [];
  const spanLines = (node: TypeScriptModule.Node): { start: number; end: number } => {
    const startPos = node.getStart(sf);
    const endPos = Math.max(startPos, node.getEnd() - 1);
    return {
      start: sf.getLineAndCharacterOfPosition(startPos).line + 1,
      end: sf.getLineAndCharacterOfPosition(endPos).line + 1,
    };
  };
  const hasExportModifier = (node: TypeScriptModule.HasModifiers): boolean =>
    Boolean(ts.getModifiers(node)?.some(m => m.kind === ts.SyntaxKind.ExportKeyword));

  for (const stmt of sf.statements) {
    if (ts.isVariableStatement(stmt)) {
      const isExported = hasExportModifier(stmt);
      const decls = stmt.declarationList.declarations;
      for (const decl of decls) {
        if (!ts.isIdentifier(decl.name)) continue;
        const targetNode = decls.length === 1 ? stmt : decl;
        const { start, end } = spanLines(targetNode);
        if (isCoveredByAny(start)) continue;
        const unwrapped = decl.initializer ? unwrapTsExpression(ts, decl.initializer) : undefined;
        const isCallable = Boolean(unwrapped && (ts.isArrowFunction(unwrapped) || ts.isFunctionExpression(unwrapped)));
        if (!isExported && !isCallable) continue;
        const kind: SnapshotBlock["kind"] = isCallable ? "function" : "const";
        const name = decl.name.text;
        out.push({
          block: { start, end, kind, label: `${kind} ${name}` },
          name,
          qualifiedName: name,
        });
      }
      continue;
    }
    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      const { start, end } = spanLines(stmt);
      if (!isCoveredByAny(start)) {
        const name = stmt.name.text;
        out.push({
          block: { start, end, kind: "function", label: `function ${name}` },
          name,
          qualifiedName: name,
        });
      }
      continue;
    }
    if (ts.isClassDeclaration(stmt) && stmt.name) {
      const className = stmt.name.text;
      const { start, end } = spanLines(stmt);
      if (!isCoveredByAny(start)) {
        out.push({
          block: { start, end, kind: "class", label: `class ${className}` },
          name: className,
          qualifiedName: className,
        });
      }
      for (const member of stmt.members) {
        const isCallableMember = ts.isMethodDeclaration(member)
          || ts.isGetAccessorDeclaration(member)
          || ts.isSetAccessorDeclaration(member)
          || (ts.isPropertyDeclaration(member) && Boolean(member.initializer && (() => {
            const u = unwrapTsExpression(ts, member.initializer);
            return ts.isArrowFunction(u) || ts.isFunctionExpression(u);
          })()));
        if (!isCallableMember || !member.name || !ts.isIdentifier(member.name)) continue;
        const mSpan = spanLines(member);
        if (isCoveredByNonContainer(mSpan.start)) continue;
        const mName = member.name.text;
        const qualifiedName = className !== mName ? `${className}.${mName}` : mName;
        out.push({
          block: { start: mSpan.start, end: mSpan.end, kind: "function", label: `function ${mName}` },
          name: mName,
          qualifiedName,
          ...(className !== mName ? { parent: className } : {}),
        });
      }
      continue;
    }
    if (
      (ts.isTypeAliasDeclaration(stmt) || ts.isInterfaceDeclaration(stmt) || ts.isEnumDeclaration(stmt))
      && stmt.name
    ) {
      const { start, end } = spanLines(stmt);
      if (!isCoveredByAny(start)) {
        const name = stmt.name.text;
        out.push({
          block: { start, end, kind: "type", label: `type ${name}` },
          name,
          qualifiedName: name,
        });
      }
    }
  }
  return out;
}
export interface StructuralBlockResult {
  blocks: SnapshotBlock[];
  cache: "hit" | "miss";
  parseMs: number;
  workerPid?: number;
}
export interface SyntaxDiagnostic {
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  kind: "ERROR" | "MISSING";
  nodeType: string;
}
export interface StructuralSyntaxResult {
  diagnostics: SyntaxDiagnostic[];
  parseMs: number;
  workerPid?: number;
}

const EXTENSIONS = new Map<string, string>([
  [".ts", "typescript"], [".mts", "typescript"], [".cts", "typescript"], [".tsx", "tsx"],
  [".js", "javascript"], [".mjs", "javascript"], [".cjs", "javascript"], [".jsx", "tsx"],
  [".py", "python"], [".pyi", "python"],
  [".go", "go"], [".rs", "rust"], [".java", "java"],
  [".kt", "kotlin"], [".kts", "kotlin"],
  [".c", "c"], [".h", "c"],
  [".cpp", "cpp"], [".hpp", "cpp"], [".cc", "cpp"], [".cxx", "cpp"],
  [".rb", "ruby"], [".php", "php"], [".phtml", "php"],
  [".scala", "scala"], [".sc", "scala"],
  [".cs", "csharp"], [".swift", "swift"],
  [".ex", "elixir"], [".exs", "elixir"],
  [".sh", "bash"], [".bash", "bash"], [".bats", "bash"],
  [".md", "markdown"], [".mdx", "markdown"], [".markdown", "markdown"],
]);

const cache = new Map<string, { result: StructuralBlockResult; bytes: number }>();
const lastByPath = new Map<string, { text: string; result: StructuralBlockResult }>();
let cacheBytes = 0;

export function structuralLanguage(path: string): string | undefined {
  return EXTENSIONS.get(extname(path).toLowerCase());
}

export function supportedStructuralLanguages(): string[] {
  return [...new Set(EXTENSIONS.values())].sort();
}

export async function resolveStructuralBlocks(input: {
  path: string;
  text: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<StructuralBlockResult | undefined> {
  const language = structuralLanguage(input.path);
  if (!language || !input.text) return undefined;
  const last = lastByPath.get(input.path);
  if (last?.text === input.text) return { ...last.result, cache: "hit" };
  const digest = computeDigest(input.text);
  const key = `${digest}:${language}:native`;
  const existing = cache.get(key);
  if (existing) {
    touch(key, existing);
    return { ...existing.result, cache: "hit" };
  }
  if (input.signal?.aborted) return undefined;
  try {
    const output = await callPiNav({
      root: safeNativeRoot(),
      operation: "pi_nav_outline",
      args: { path: input.path, mode: "blocks", suppliedSource: input.text },
      timeoutMs: boundedTimeout(input.timeoutMs),
      signal: input.signal,
    });
    const data = output.structured.data as {
      supported?: boolean;
      blocks?: SnapshotBlock[];
      cache?: string;
      parseMs?: number;
    };
    if (data.supported === false) return undefined;
    const result: StructuralBlockResult = {
      blocks: Array.isArray(data.blocks) ? data.blocks : [],
      cache: data.cache === "hit" ? "hit" : "miss",
      parseMs: Number(data.parseMs ?? 0),
    };
    putCache(key, result, Buffer.byteLength(input.text, "utf8"));
    lastByPath.set(input.path, { text: input.text, result });
    return result;
  } catch {
    return undefined;
  }
}

export async function resolveSyntaxDiagnostics(input: {
  path: string;
  text: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<StructuralSyntaxResult | undefined> {
  const language = structuralLanguage(input.path);
  if (!language || input.signal?.aborted) return undefined;
  try {
    const output = await callPiNav({
      root: safeNativeRoot(),
      operation: "pi_nav_outline",
      args: { path: input.path, mode: "syntax", suppliedSource: input.text },
      timeoutMs: boundedTimeout(input.timeoutMs),
      signal: input.signal,
    });
    const data = output.structured.data as {
      supported?: boolean;
      diagnostics?: SyntaxDiagnostic[];
      parseMs?: number;
    };
    if (data.supported === false) return undefined;
    return {
      diagnostics: Array.isArray(data.diagnostics) ? data.diagnostics : [],
      parseMs: Number(data.parseMs ?? 0),
    };
  } catch {
    return undefined;
  }
}

/** No-op: structural parsing now runs in-process via native pi-nav with zero child processes. */
export async function shutdownStructuralBlockResolver(): Promise<void> {}

function safeNativeRoot(): string {
  try {
    const cwd = process.cwd();
    if (existsSync(cwd)) return cwd;
  } catch {}
  return tmpdir();
}

function boundedTimeout(value?: number): number {
  return Number.isFinite(value) && Number(value) > 0 ? Math.min(Math.floor(Number(value)), 10_000) : 2_000;
}

function putCache(key: string, result: StructuralBlockResult, bytes: number): void {
  cache.set(key, { result, bytes });
  cacheBytes += bytes;
  while (cacheBytes > cacheLimit() && cache.size > 1) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    const removed = cache.get(oldest);
    cache.delete(oldest);
    cacheBytes -= removed?.bytes ?? 0;
  }
}

function touch(key: string, value: { result: StructuralBlockResult; bytes: number }): void {
  cache.delete(key);
  cache.set(key, value);
}

function cacheLimit(): number {
  const value = Number(process.env.PI_NAV_BLOCK_CACHE_BYTES ?? 32 * 1024 * 1024);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 32 * 1024 * 1024;
}

export interface BlockSymbolInfo {
  block: SnapshotBlock;
  name: string;
  qualifiedName: string;
  parent?: string;
}

function cleanBlockBaseName(block: SnapshotBlock, firstLine: string): { name: string; receiver?: string } {
  const goMethod = /^\s*func\s*\(\s*(?:[A-Za-z_][A-Za-z0-9_]*\s+)?\*?([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]+\])?\s*\)\s*([A-Za-z_][A-Za-z0-9_]*)\b/.exec(firstLine);
  if (goMethod) {
    return { receiver: goMethod[1]!, name: goMethod[2]! };
  }
  const goType = /^\s*type\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(block.label);
  if (goType) return { name: goType[1]! };

  const implMatch = /^\s*impl(?:\s*<[^>]*>)?\s+(?:[A-Za-z0-9_:<>]+\s+for\s+)?([A-Za-z_][A-Za-z0-9_]*)/.exec(block.label);
  if (implMatch) return { name: implMatch[1]! };

  const prefixed = /^(?:function|class|method|interface|struct|enum|trait|type|module|namespace|section|def|fn)\s+(.+)$/i.exec(block.label.trim());
  if (prefixed) {
    const raw = prefixed[1]!.replace(/\s*\{.*$/, "").replace(/\s*\(.*$/, "").trim();
    if (raw) return { name: raw };
  }

  const fallback = block.label.replace(/\s*\{.*$/, "").replace(/\s*\(.*$/, "").trim();
  return { name: fallback || block.label };
}

export function extractBlockSymbolInfo(
  blocks: readonly SnapshotBlock[],
  sourceLines: readonly string[],
): BlockSymbolInfo[] {
  const baseByBlock = new Map<SnapshotBlock, { name: string; receiver?: string }>();
  for (const block of blocks) {
    const firstLine = sourceLines[block.start - 1] ?? "";
    baseByBlock.set(block, cleanBlockBaseName(block, firstLine));
  }
  const containerKinds = new Set(["class", "struct", "interface", "impl", "module", "namespace", "enum", "trait"]);
  return blocks.map(block => {
    const base = baseByBlock.get(block)!;
    let parent = base.receiver;
    if (!parent) {
      let tightest: SnapshotBlock | undefined;
      for (const candidate of blocks) {
        if (candidate === block) continue;
        if (!containerKinds.has(candidate.kind.toLowerCase())) continue;
        if (candidate.start < block.start && candidate.end >= block.end) {
          if (!tightest || (candidate.end - candidate.start) < (tightest.end - tightest.start)) {
            tightest = candidate;
          }
        }
      }
      if (tightest) parent = baseByBlock.get(tightest)?.name;
    }
    const alreadyQualified = base.name.includes("::");
    const isRustImplParent = Boolean(
      parent
      && blocks.some(candidate =>
        candidate.start < block.start
        && candidate.end >= block.end
        && /^\s*impl\b/.test(candidate.label)
        && baseByBlock.get(candidate)?.name === parent,
      ),
    );
    const qualifiedName = alreadyQualified
      ? base.name
      : (parent && parent !== base.name
        ? `${parent}${isRustImplParent ? "::" : "."}${base.name}`
        : base.name);
    return {
      block,
      name: base.name,
      qualifiedName,
      ...(parent && parent !== base.name ? { parent } : {}),
    };
  });
}

function extractSingleLineFallbackSymbols(
  sourceLines: readonly string[],
  existingBlocks: readonly SnapshotBlock[],
  filePath?: string,
): BlockSymbolInfo[] {
  const containerKinds = new Set(["class", "struct", "interface", "impl", "module", "namespace", "enum", "trait"]);
  const primaryInfo = extractBlockSymbolInfo(existingBlocks, sourceLines);
  const isCoveredByNonContainer = (lineNo: number): boolean =>
    existingBlocks.some(b => !containerKinds.has(b.kind.toLowerCase()) && lineNo >= b.start && lineNo <= b.end);
  const isCoveredByAny = (lineNo: number): boolean =>
    existingBlocks.some(b => lineNo >= b.start && lineNo <= b.end);
  const tightestContainerAt = (lineNo: number): BlockSymbolInfo | undefined => {
    let best: BlockSymbolInfo | undefined;
    for (const info of primaryInfo) {
      if (!containerKinds.has(info.block.kind.toLowerCase())) continue;
      if (lineNo > info.block.start && lineNo < info.block.end) {
        if (!best || (info.block.end - info.block.start) < (best.block.end - best.block.start)) {
          best = info;
        }
      }
    }
    return best;
  };
  const ext = filePath ? extname(filePath).toLowerCase() : "";
  const sourceText = sourceLines.join("\n");
  if (filePath && JS_TS_AST_EXTENSIONS.has(ext)) {
    const astSymbols = extractJsTsAstFallbackSymbols(sourceText, filePath, ext, isCoveredByAny, isCoveredByNonContainer);
    if (astSymbols) return astSymbols;
  }
  const out: BlockSymbolInfo[] = [];
  const maskedLines = blankOutStringsAndComments(sourceText, ext, { blankTemplateExpressions: true }).split("\n");
  const topLevelPatterns: Array<{ kind: string; re: RegExp; hasReceiver?: boolean; isConstLike?: boolean; isExported?: boolean }> = [
    { kind: "const", re: /^\s*export\s+(?:default\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=/, isConstLike: true, isExported: true },
    { kind: "const", re: /^\s*(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=/, isConstLike: true, isExported: false },
    { kind: "type", re: /^\s*export\s+(?:type|interface|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/ },
    { kind: "type", re: /^\s*type\s+([A-Za-z_]\w*)\b/ },
  ];
  // Single-line class/impl methods inside container blocks when outline skips 1-line bodies.
  const methodPatterns: Array<{ kind: SnapshotBlock["kind"]; re: RegExp }> = [
    { kind: "function", re: /^\s*(?:public\s+|private\s+|protected\s+)?(?:static\s+)?(?:readonly\s+)?(?:async\s+)?(?:get\s+|set\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]*>)?\s*\([^)]*\)(?:\s*:\s*[^{]+)?\s*\{.*\}\s*;?\s*$/ },
    { kind: "function", re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)\s*(?:<[^>]*>)?\s*\([^)]*\)[^{]*\{.*\}\s*$/ },
  ];
  const METHOD_KEYWORDS = new Set(["if", "for", "while", "switch", "catch", "return", "function", "class"]);
  // Do not re-scan function/class declarations via regex fallback when Tree-sitter already parsed blocks for this file.
  if (existingBlocks.length === 0) {
    topLevelPatterns.push(
      { kind: "function", re: /^\s*export\s+(?:default\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/ },
      { kind: "function", re: /^\s*(?:async\s+)?function\*?\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/ },
      { kind: "class", re: /^\s*(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/ },
      { kind: "function", re: /^\s*func\s*\(\s*(?:[A-Za-z_]\w*\s+)?\*?([A-Za-z_]\w*)(?:\[[^\]]+\])?\s*\)\s*([A-Za-z_]\w*)\s*\(/, hasReceiver: true },
      { kind: "function", re: /^\s*func\s+([A-Za-z_]\w*)(?:\[[^\]]+\])?\s*\(/ },
      { kind: "function", re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)\b/ },
      { kind: "function", re: /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/ },
    );
  }
  const scanBalancedEndLine = (startIdx: number, maxSpan = 400): number | undefined => {
    let brace = 0;
    let paren = 0;
    let bracket = 0;
    let sawOpen = false;
    const limit = Math.min(maskedLines.length - 1, startIdx + maxSpan);
    for (let j = startIdx; j <= limit; j++) {
      const ml = maskedLines[j] ?? "";
      for (const ch of ml) {
        if (ch === "{") { brace++; sawOpen = true; }
        else if (ch === "}") brace--;
        else if (ch === "(") { paren++; sawOpen = true; }
        else if (ch === ")") paren--;
        else if (ch === "[") { bracket++; sawOpen = true; }
        else if (ch === "]") bracket--;
      }
      if (brace < 0 || paren < 0 || bracket < 0) return undefined;
      if (brace === 0 && paren === 0 && bracket === 0) {
        const trimmed = ml.trim();
        if (sawOpen) {
          // Multiline parameter list before arrow body (e.g. `const fn = (\n  a: number,\n) =>\n  { ... }`)
          if (/(?:=>|=|:|\?|\|\||&&)\s*$/.test(trimmed)) continue;
          return j + 1;
        }
        if (trimmed.endsWith(";")) return j + 1;
        if (j === startIdx && !/(?:=>|=|,|\?|:|\|\||&&)\s*$/.test(trimmed)) return j + 1;
      }
    }
    return undefined;
  };
  for (let i = 0; i < sourceLines.length; i++) {
    const lineNo = i + 1;
    const line = maskedLines[i] ?? "";
    if (!line.trim()) continue;
    const container = !isCoveredByNonContainer(lineNo) ? tightestContainerAt(lineNo) : undefined;
    if (container) {
      for (const mp of methodPatterns) {
        const m = mp.re.exec(line);
        if (!m) continue;
        const name = m[1]!;
        if (METHOD_KEYWORDS.has(name)) continue;
        const parent = container.name;
        const qualifiedName = parent && parent !== name ? `${parent}.${name}` : name;
        out.push({
          block: { start: lineNo, end: lineNo, kind: mp.kind, label: `${mp.kind} ${name}` },
          name,
          qualifiedName,
          ...(parent && parent !== name ? { parent } : {}),
        });
        break;
      }
      continue;
    }
    if (isCoveredByAny(lineNo)) continue;
    for (const pat of topLevelPatterns) {
      const m = pat.re.exec(line);
      if (!m) continue;
      let endLine = lineNo;
      let resolvedKind = pat.kind;
      if (pat.isConstLike) {
        // Non-exported const/let fallback: only capture top-level (unindented) arrow functions / function expressions
        if (!pat.isExported && /^\s+/.test(sourceLines[i] ?? "")) break;
        const scannedEnd = scanBalancedEndLine(i);
        if (scannedEnd === undefined) break;
        endLine = scannedEnd;
        const spanMasked = maskedLines.slice(i, endLine).join("\n");
        const isCallable = /=>/.test(spanMasked) || /\bfunction\b/.test(spanMasked);
        if (!pat.isExported && !isCallable) break;
        if (isCallable) resolvedKind = "function";
      } else {
        // Single-line declarations must close on the same line (balanced braces).
        let braceDelta = 0;
        for (const ch of line) {
          if (ch === "{") braceDelta++;
          else if (ch === "}") braceDelta--;
        }
        if (braceDelta > 0) break;
      }
      const parent = pat.hasReceiver ? m[1] : undefined;
      const name = pat.hasReceiver ? m[2]! : m[1]!;
      const qualifiedName = parent ? `${parent}.${name}` : name;
      out.push({
        block: { start: lineNo, end: endLine, kind: resolvedKind as SnapshotBlock["kind"], label: `${resolvedKind} ${name}` },
        name,
        qualifiedName,
        ...(parent ? { parent } : {}),
      });
      if (endLine > lineNo) i = endLine - 1;
      break;
    }
  }
  return out;
}

function normalizeSymbolQuery(raw: string): string {
  let s = raw.trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")) || (s.startsWith("`") && s.endsWith("`")))) {
    s = s.slice(1, -1).trim();
  }
  // Normalize Go receiver syntax `(*Server).Evaluate` -> `Server.Evaluate` and Rust `Foo::bar` -> `Foo.bar`
  s = s.replace(/^\(\s*\*?([A-Za-z_][A-Za-z0-9_]*)\s*\)\./, "$1.").replace(/::/g, ".");
  return s;
}

export function matchSymbolInBlocks(
  rawQuery: string,
  blocks: readonly SnapshotBlock[],
  sourceLines: readonly string[],
  filePath?: string,
): { matches: BlockSymbolInfo[]; available: BlockSymbolInfo[] } {
  const query = normalizeSymbolQuery(rawQuery);
  const primary = extractBlockSymbolInfo(blocks, sourceLines);
  const fallbacks = extractSingleLineFallbackSymbols(sourceLines, blocks, filePath);
  const all = [...primary, ...fallbacks].sort((a, b) => a.block.start - b.block.start || a.block.end - b.block.end);

  const dedupe = (list: BlockSymbolInfo[]): BlockSymbolInfo[] => {
    const seen = new Set<string>();
    return list.filter(item => {
      const key = `${item.block.start}:${item.block.end}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };

  if (!query) return { matches: [], available: dedupe(all) };

  const isQualified = query.includes(".");
  if (isQualified) {
    const exact = dedupe(all.filter(item =>
      item.qualifiedName === query
      || normalizeSymbolQuery(item.block.label) === query,
    ));
    return { matches: exact, available: dedupe(all) };
  }

  const exactTop = dedupe(all.filter(item => item.name === query || item.qualifiedName === query || item.block.label.trim() === query));
  if (exactTop.length > 0) {
    return { matches: exactTop, available: dedupe(all) };
  }

  return { matches: [], available: dedupe(all) };
}
