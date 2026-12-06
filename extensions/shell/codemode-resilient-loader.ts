// <20ms Resilient ESM Loader for Node 24 codemode & `probe()`:
// 1) Transparent .tsx / .jsx transpilation via typescript (JsxEmit.ReactJSX) + virtual react/jsx-runtime fallback
// 2) Extensionless relative imports (./foo -> .ts/.tsx/.js/index.*) + tsconfig.json paths (@/* -> src/*)
// 3) .css / .scss / .svg / .png non-code asset stubbing (Proxy returning class-name strings)
// 4) Virtual private-symbol extraction (?__jeito_probe=<sym>) without editing disk
// 5) Saved Continuous Probes (`cm-probes.json`) with <=250ms auto-re-run after edit/write
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Worker } from "node:worker_threads";
import ts from "typescript";
import { withFileLock } from "./codemode-store.ts";
const STYLE_EXTENSIONS = new Set([".css", ".scss", ".sass", ".less", ".styl"]);
const BINARY_ASSET_EXTENSIONS = new Set([
  ".svg", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".avif",
  ".woff", ".woff2", ".ttf", ".eot", ".otf", ".mp4", ".webm", ".mp3", ".wav", ".pdf",
]);
const RESOLVE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json"];
const VALID_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const PROBE_STORE_FILE = "cm-probes.json";
const DEFAULT_SAVED_PROBE_TIMEOUT_MS = 250;
const MAX_SAVED_PROBE_TIMEOUT_MS = 2_000;

interface TsconfigPathsConfig {
  configDir: string;
  baseDir: string;
  paths: Record<string, string[]>;
  jsx?: string;
  jsxFactory?: string;
  jsxFragmentFactory?: string;
  jsxImportSource?: string;
  mtimeMs: number;
}

const tsconfigCache = new Map<string, { config: TsconfigPathsConfig | null; checkedAt: number }>();

function stripJsonc(raw: string): string {
  let out = "";
  let inStr = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    const next = raw[i + 1];
    if (inStr) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < raw.length && raw[i] !== "\n") i++;
      if (i < raw.length) out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i++;
      i++;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, "$1");
}

interface ResolvedTsconfigPartial {
  baseDir?: string;
  pathsBaseDir?: string;
  paths?: Record<string, string[]>;
  jsx?: string;
  jsxFactory?: string;
  jsxFragmentFactory?: string;
  jsxImportSource?: string;
}

function resolveExtendsPath(configDir: string, extSpec: string): string | null {
  if (!extSpec.startsWith(".")) return null;
  const candidate = resolve(configDir, extSpec);
  try {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  } catch {}
  const withJson = `${candidate}.json`;
  try {
    if (existsSync(withJson) && statSync(withJson).isFile()) return withJson;
  } catch {}
  return null;
}

function readTsconfigFile(configPath: string, depth = 0): ResolvedTsconfigPartial {
  if (depth > 8 || !existsSync(configPath)) return {};
  try {
    const configDir = dirname(configPath);
    const parsed = JSON.parse(stripJsonc(readFileSync(configPath, "utf8")));
    let merged: ResolvedTsconfigPartial = {};
    const extendsList = typeof parsed?.extends === "string"
      ? [parsed.extends]
      : Array.isArray(parsed?.extends)
        ? parsed.extends.filter((x: unknown): x is string => typeof x === "string")
        : [];
    for (const extSpec of extendsList) {
      const parentPath = resolveExtendsPath(configDir, extSpec);
      if (!parentPath) continue;
      const parentMerged = readTsconfigFile(parentPath, depth + 1);
      if (parentMerged.baseDir) merged.baseDir = parentMerged.baseDir;
      if (parentMerged.pathsBaseDir) merged.pathsBaseDir = parentMerged.pathsBaseDir;
      if (parentMerged.paths) merged.paths = { ...(merged.paths ?? {}), ...parentMerged.paths };
      if (parentMerged.jsx) merged.jsx = parentMerged.jsx;
      if (parentMerged.jsxFactory) merged.jsxFactory = parentMerged.jsxFactory;
      if (parentMerged.jsxFragmentFactory) merged.jsxFragmentFactory = parentMerged.jsxFragmentFactory;
      if (parentMerged.jsxImportSource) merged.jsxImportSource = parentMerged.jsxImportSource;
    }
    const co = parsed?.compilerOptions;
    if (co && typeof co === "object") {
      // TypeScript resolves baseUrl relative to the tsconfig file that declared baseUrl, NOT child configs.
      if (typeof co.baseUrl === "string") {
        merged.baseDir = resolve(configDir, co.baseUrl);
      }
      if (co.paths && typeof co.paths === "object") {
        merged.paths = { ...(merged.paths ?? {}), ...co.paths };
        merged.pathsBaseDir = configDir;
      }
      if (typeof co.jsx === "string" && co.jsx.trim()) merged.jsx = co.jsx.trim();
      if (typeof co.jsxFactory === "string" && co.jsxFactory.trim()) merged.jsxFactory = co.jsxFactory.trim();
      if (typeof co.jsxFragmentFactory === "string" && co.jsxFragmentFactory.trim()) merged.jsxFragmentFactory = co.jsxFragmentFactory.trim();
      if (typeof co.jsxImportSource === "string" && co.jsxImportSource.trim()) merged.jsxImportSource = co.jsxImportSource.trim();
    }
    return merged;
  } catch {
    return {};
  }
}

export function parseTsconfigPaths(startDir: string): TsconfigPathsConfig | null {
  const norm = resolve(startDir || process.cwd());
  const cached = tsconfigCache.get(norm);
  if (cached && Date.now() - cached.checkedAt < 2000) {
    if (!cached.config) return null;
    try {
      const candidate = join(cached.config.configDir, "tsconfig.json");
      if (existsSync(candidate) && statSync(candidate).mtimeMs === cached.config.mtimeMs) {
        return cached.config;
      }
    } catch {}
  }

  let dir = norm;
  while (true) {
    const candidate = join(dir, "tsconfig.json");
    if (existsSync(candidate)) {
      try {
        const st = statSync(candidate);
        const parsed = readTsconfigFile(candidate);
        const paths = parsed.paths && typeof parsed.paths === "object" ? parsed.paths : {};
        const baseDir = parsed.baseDir ?? parsed.pathsBaseDir ?? dir;
        const cfg: TsconfigPathsConfig = {
          configDir: dir,
          baseDir,
          paths,
          ...(parsed.jsx ? { jsx: parsed.jsx } : {}),
          ...(parsed.jsxFactory ? { jsxFactory: parsed.jsxFactory } : {}),
          ...(parsed.jsxFragmentFactory ? { jsxFragmentFactory: parsed.jsxFragmentFactory } : {}),
          ...(parsed.jsxImportSource ? { jsxImportSource: parsed.jsxImportSource } : {}),
          mtimeMs: st.mtimeMs,
        };
        tsconfigCache.set(norm, { config: cfg, checkedAt: Date.now() });
        return cfg;
      } catch {
        break;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  tsconfigCache.set(norm, { config: null, checkedAt: Date.now() });
  return null;
}

export function resolveExtensionlessFile(candidatePath: string): string | null {
  try {
    if (existsSync(candidatePath) && statSync(candidatePath).isFile()) {
      return candidatePath;
    }
  } catch {}

  // TypeScript ESM convention: import "./foo.js" -> "./foo.ts" or "./foo.tsx"
  const ext = extname(candidatePath).toLowerCase();
  if (ext === ".js" || ext === ".mjs" || ext === ".jsx") {
    const stem = candidatePath.slice(0, -ext.length);
    const tsCandidates = ext === ".mjs" ? [`${stem}.mts`, `${stem}.ts`] : [`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`];
    for (const alt of tsCandidates) {
      try {
        if (existsSync(alt) && statSync(alt).isFile()) return alt;
      } catch {}
    }
  }

  for (const tryExt of RESOLVE_EXTENSIONS) {
    const withExt = `${candidatePath}${tryExt}`;
    try {
      if (existsSync(withExt) && statSync(withExt).isFile()) return withExt;
    } catch {}
  }

  try {
    if (existsSync(candidatePath) && statSync(candidatePath).isDirectory()) {
      for (const tryExt of RESOLVE_EXTENSIONS) {
        const idx = join(candidatePath, `index${tryExt}`);
        if (existsSync(idx) && statSync(idx).isFile()) return idx;
      }
    }
  } catch {}

  return null;
}

export function resolveAliasOrExtensionless(specifier: string, parentDir: string): string | null {
  const cleanSpec = specifier.split(/[?#]/)[0]!;
  if (!cleanSpec || cleanSpec.startsWith("node:") || cleanSpec.startsWith("data:") || cleanSpec.startsWith("file:")) {
    return null;
  }

  // 1. Relative or absolute path
  if (cleanSpec.startsWith("./") || cleanSpec.startsWith("../") || cleanSpec === "." || cleanSpec === ".." || isAbsolute(cleanSpec)) {
    const abs = isAbsolute(cleanSpec) ? cleanSpec : resolve(parentDir, cleanSpec);
    const resolved = resolveExtensionlessFile(abs);
    if (resolved) return resolved;
    const ext = extname(cleanSpec).toLowerCase();
    if (STYLE_EXTENSIONS.has(ext) || BINARY_ASSET_EXTENSIONS.has(ext)) {
      return abs;
    }
    return null;
  }

  // 2. tsconfig.json paths alias (e.g. @/* -> src/*)
  const tsconfig = parseTsconfigPaths(parentDir);
  if (!tsconfig) return null;

  for (const [pattern, targets] of Object.entries(tsconfig.paths)) {
    if (!Array.isArray(targets) || targets.length === 0) continue;
    const starIdx = pattern.indexOf("*");
    let captured: string | null = null;
    if (starIdx === -1) {
      if (cleanSpec === pattern) captured = "";
    } else {
      const prefix = pattern.slice(0, starIdx);
      const suffix = pattern.slice(starIdx + 1);
      if (cleanSpec.startsWith(prefix) && cleanSpec.endsWith(suffix) && cleanSpec.length >= prefix.length + suffix.length) {
        captured = cleanSpec.slice(prefix.length, suffix.length ? cleanSpec.length - suffix.length : undefined);
      }
    }
    if (captured === null) continue;
    for (const target of targets) {
      const substituted = target.includes("*") ? target.replace("*", captured) : target;
      const absTarget = resolve(tsconfig.baseDir, substituted);
      const hit = resolveExtensionlessFile(absTarget);
      if (hit) return hit;
      const ext = extname(substituted).toLowerCase();
      if (STYLE_EXTENSIONS.has(ext) || BINARY_ASSET_EXTENSIONS.has(ext)) {
        return absTarget;
      }
    }
  }
  return null;
}

export function createAssetStubSource(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  if (STYLE_EXTENSIONS.has(ext)) {
    return [
      "const styles = new Proxy(Object.create(null), {",
      "  get(_target, prop) {",
      '    if (prop === "__esModule") return true;',
      '    if (prop === "default") return styles;',
      '    if (typeof prop === "symbol") return undefined;',
      "    return String(prop);",
      "  },",
      "});",
      "export default styles;",
    ].join("\n");
  }
  const label = basename(filePath);
  return [
    `export default ${JSON.stringify(label)};`,
    `export const ReactComponent = () => null;`,
  ].join("\n");
}

const VIRTUAL_JSX_RUNTIME_URL = "jeito-virtual://react/jsx-runtime";
const VIRTUAL_JSX_RUNTIME_SOURCE = [
  "export const Fragment = Symbol.for('react.fragment');",
  "export function jsx(type, props, key) { return { $$typeof: Symbol.for('react.transitional.element'), type, key: key ?? null, props: props ?? {} }; }",
  "export const jsxs = jsx;",
  "export const jsxDEV = jsx;",
  "export default { Fragment, jsx, jsxs, jsxDEV };",
].join("\n");

const transpileCache = new Map<string, { raw: string; out: string }>();
const MAX_TRANSPILE_CACHE = 128;

function cacheTranspiled(key: string, raw: string, out: string): string {
  transpileCache.set(key, { raw, out });
  if (transpileCache.size > MAX_TRANSPILE_CACHE) {
    const oldest = transpileCache.keys().next().value;
    if (oldest !== undefined) transpileCache.delete(oldest);
  }
  return out;
}

export function transpileTsxSource(source: string, filePath: string): string {
  const tsCfg = parseTsconfigPaths(dirname(filePath));
  const rawJsx = tsCfg?.jsx?.toLowerCase();
  let jsxEmit = ts.JsxEmit.ReactJSX;
  if (rawJsx === "react" || rawJsx === "react-native") {
    jsxEmit = ts.JsxEmit.React;
  } else if (rawJsx === "react-jsxdev") {
    jsxEmit = ts.JsxEmit.ReactJSXDev;
  } else if (!rawJsx && tsCfg?.jsxFactory) {
    jsxEmit = ts.JsxEmit.React;
  }
  const result = ts.transpileModule(source, {
    fileName: filePath,
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      jsx: jsxEmit,
      ...(tsCfg?.jsxFactory ? { jsxFactory: tsCfg.jsxFactory } : {}),
      ...(tsCfg?.jsxFragmentFactory ? { jsxFragmentFactory: tsCfg.jsxFragmentFactory } : {}),
      ...(tsCfg?.jsxImportSource ? { jsxImportSource: tsCfg.jsxImportSource } : {}),
      esModuleInterop: true,
      allowSyntheticDefaultImports: true,
      sourceMap: false,
      verbatimModuleSyntax: false,
    },
  });
  return result.outputText;
}

function transpileCtsToCommonJs(source: string, filePath: string): string {
  const result = ts.transpileModule(source, {
    fileName: filePath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
      allowSyntheticDefaultImports: true,
      sourceMap: false,
      verbatimModuleSyntax: false,
    },
  });
  return result.outputText;
}

function fastTranspileSource(source: string, filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".js" || ext === ".mjs") return source;
  if (ext === ".cts") return transpileCtsToCommonJs(source, filePath);
  if (ext === ".ts" || ext === ".mts") {
    const stripFn = (nodeModule as any).stripTypeScriptTypes;
    if (typeof stripFn === "function") {
      try {
        return stripFn(source, { mode: "transform" });
      } catch {
        // Fall back to ts.transpileModule for legacy TS features (e.g. decorators/namespaces)
      }
    }
  }
  return transpileTsxSource(source, filePath);
}

/** Check whether `symName` is declared as a top-level value binding (exported or module-private) strictly via TS AST. */
function inspectTopLevelSymbol(source: string, filePath: string, symName: string): { declared: boolean; exported: boolean } {
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.ESNext, true);
  let declared = false;
  let exported = false;

  const hasModifier = (node: ts.Node, kind: ts.SyntaxKind): boolean =>
    ts.canHaveModifiers(node) && Boolean(ts.getModifiers(node)?.some((m) => m.kind === kind));

  if (symName === "default") {
    for (const stmt of sf.statements) {
      if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) return { declared: false, exported: true };
      if (hasModifier(stmt, ts.SyntaxKind.DefaultKeyword) && hasModifier(stmt, ts.SyntaxKind.ExportKeyword)) {
        return { declared: false, exported: true };
      }
    }
    return { declared: false, exported: false };
  }

  const collectBindingName = (name: ts.BindingName): boolean => {
    if (ts.isIdentifier(name)) return name.text === symName;
    if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
      for (const el of name.elements) {
        if (ts.isBindingElement(el) && collectBindingName(el.name)) return true;
      }
    }
    return false;
  };

  for (const stmt of sf.statements) {
    if (hasModifier(stmt, ts.SyntaxKind.DeclareKeyword)) continue;
    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === symName) {
      if (stmt.body) {
        declared = true;
        if (hasModifier(stmt, ts.SyntaxKind.ExportKeyword)) exported = true;
      }
    } else if (ts.isClassDeclaration(stmt) && stmt.name?.text === symName) {
      declared = true;
      if (hasModifier(stmt, ts.SyntaxKind.ExportKeyword)) exported = true;
    } else if (ts.isEnumDeclaration(stmt) && stmt.name.text === symName) {
      declared = true;
      if (hasModifier(stmt, ts.SyntaxKind.ExportKeyword)) exported = true;
    } else if (ts.isVariableStatement(stmt)) {
      const isExp = hasModifier(stmt, ts.SyntaxKind.ExportKeyword);
      for (const decl of stmt.declarationList.declarations) {
        if (collectBindingName(decl.name)) {
          declared = true;
          if (isExp) exported = true;
        }
      }
    } else if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const el of stmt.exportClause.elements) {
        if (el.name.text === symName) {
          exported = true;
        }
      }
    }
  }
  return { declared, exported };
}

export function buildVirtualPrivateSymbolModule(source: string, filePath: string, symName: string): string {
  if (!VALID_IDENT_RE.test(symName)) {
    throw new Error(`Invalid probe symbol name: ${symName}`);
  }
  const info = inspectTopLevelSymbol(source, filePath, symName);
  let augmented = source;
  if (info.declared) {
    augmented = `${source}\nexport const __jeito_probe_target__ = ${symName};\nexport const __jeito_probe_exported__ = ${info.exported ? "true" : "false"};\n`;
  } else {
    augmented = `${source}\nexport const __jeito_probe_exported__ = ${info.exported ? "true" : "false"};\n`;
  }
  return fastTranspileSource(augmented, filePath);
}
let loaderInstalled = false;
let defaultLoaderCwd = process.cwd();

function extractParentBustToken(parentURL?: string): string | null {
  if (!parentURL || !parentURL.startsWith("file:")) return null;
  try {
    const t = new URL(parentURL).searchParams.get("__jeito_t");
    return t || null;
  } catch {
    return null;
  }
}

interface ParentWorldParams {
  rev: string | null;
  patchId: string | null;
  patchVer: string | null;
}

function extractParentWorldParams(parentURL?: string): ParentWorldParams | null {
  if (!parentURL || !parentURL.startsWith("file:")) return null;
  try {
    const sp = new URL(parentURL).searchParams;
    const rev = sp.get("rev");
    const patchId = sp.get("__jeito_patch");
    const patchVer = sp.get("__jeito_pv");
    if (!rev && !patchId) return null;
    return { rev, patchId, patchVer };
  } catch {
    return null;
  }
}

function decorateWorkspaceFileUrl(
  urlStr: string,
  parentBust: string | null,
  parentWorld: ParentWorldParams | null = null,
): string {
  if (!urlStr.startsWith("file:")) return urlStr;
  try {
    const u = new URL(urlStr);
    const filePath = fileURLToPath(u);
    if (filePath.includes("/node_modules/") || filePath.includes("\\node_modules\\")) {
      return urlStr;
    }
    // Canonicalize symlinked workspace paths (e.g. /tmp vs /private/tmp) so direct & transitive imports share one module instance.
    let canonicalPath = filePath;
    try {
      canonicalPath = realpathSync(filePath);
    } catch {}
    if (canonicalPath !== filePath) {
      const canonUrl = pathToFileURL(canonicalPath);
      canonUrl.search = u.search;
      canonUrl.hash = u.hash;
      u.href = canonUrl.href;
    }
    // Propagate virtual world params (`?rev=...` / `?__jeito_patch=...&__jeito_pv=...`) transitively across aliases/relative imports
    if (parentWorld) {
      if (parentWorld.rev && !u.searchParams.has("rev") && !u.searchParams.has("__jeito_patch")) {
        u.searchParams.set("rev", parentWorld.rev);
      }
      if (parentWorld.patchId && !u.searchParams.has("__jeito_patch") && !u.searchParams.has("rev")) {
        u.searchParams.set("__jeito_patch", parentWorld.patchId);
        if (parentWorld.patchVer) u.searchParams.set("__jeito_pv", parentWorld.patchVer);
      }
    }
    if (u.searchParams.has("rev") || u.searchParams.has("__jeito_patch")) {
      return u.href;
    }
    // Respect V8 REPL worker's canonical transitive-dep `?m=<digest>` cache-buster without splitting module identity via `__jeito_m`.
    if (u.searchParams.has("m") && !parentBust) {
      return u.href;
    }
    if (parentBust && !u.searchParams.has("__jeito_t")) {
      u.searchParams.set("__jeito_t", parentBust);
    }
    if (!u.searchParams.has("__jeito_m")) {
      try {
        const st = statSync(canonicalPath);
        if (st.isFile()) {
          u.searchParams.set("__jeito_m", `${st.mtimeMs}:${st.size}`);
        }
      } catch {}
    }
    return u.href;
  } catch {
    return urlStr;
  }
}

export function resilientResolveHook(
  specifier: string,
  context: { parentURL?: string; conditions?: string[] },
  nextResolve: (spec: string, ctx?: any) => any,
): any {
  if (specifier === VIRTUAL_JSX_RUNTIME_URL) {
    return { url: VIRTUAL_JSX_RUNTIME_URL, shortCircuit: true };
  }
  const qIdx = specifier.indexOf("?");
  const query = qIdx >= 0 ? specifier.slice(qIdx) : "";
  const bareSpec = qIdx >= 0 ? specifier.slice(0, qIdx) : specifier;
  if (nodeModule.isBuiltin(bareSpec)) {
    return nextResolve(specifier, context);
  }

  const parentBust = extractParentBustToken(context?.parentURL);
  const parentWorld = extractParentWorldParams(context?.parentURL);
  const parentDir = context?.parentURL && context.parentURL.startsWith("file:")
    ? dirname(fileURLToPath(context.parentURL))
    : defaultLoaderCwd;

  // Handle style & binary assets eagerly before Node tries to parse them
  const rawExt = extname(bareSpec).toLowerCase();
  if (STYLE_EXTENSIONS.has(rawExt) || BINARY_ASSET_EXTENSIONS.has(rawExt)) {
    const resolvedAsset = resolveAliasOrExtensionless(bareSpec, parentDir);
    if (resolvedAsset) {
      const url = decorateWorkspaceFileUrl(`${pathToFileURL(resolvedAsset).href}${query}`, parentBust, parentWorld);
      return { url, shortCircuit: true };
    }
  }

  // Try tsconfig alias or extensionless relative resolution when applicable
  const isRelativeOrAbs = bareSpec.startsWith("./") || bareSpec.startsWith("../") || bareSpec === "." || bareSpec === ".." || isAbsolute(bareSpec);
  const resolvedPath = resolveAliasOrExtensionless(bareSpec, parentDir);
  if (resolvedPath && (!isRelativeOrAbs || !existsSync(resolve(parentDir, bareSpec)) || STYLE_EXTENSIONS.has(extname(resolvedPath).toLowerCase()) || BINARY_ASSET_EXTENSIONS.has(extname(resolvedPath).toLowerCase()) || extname(resolvedPath).toLowerCase() === ".tsx" || extname(resolvedPath).toLowerCase() === ".jsx")) {
    const url = decorateWorkspaceFileUrl(`${pathToFileURL(resolvedPath).href}${query}`, parentBust, parentWorld);
    return { url, shortCircuit: true };
  }

  try {
    const res = nextResolve(specifier, context);
    if (res && typeof res.url === "string" && res.url.startsWith("file:") && (context?.parentURL || parentBust || parentWorld || query.includes("__jeito_"))) {
      const decorated = decorateWorkspaceFileUrl(res.url, parentBust, parentWorld);
      if (decorated !== res.url) return { ...res, url: decorated };
    }
    return res;
  } catch (err: any) {
    if (resolvedPath) {
      const url = decorateWorkspaceFileUrl(`${pathToFileURL(resolvedPath).href}${query}`, parentBust, parentWorld);
      return { url, shortCircuit: true };
    }
    if (bareSpec === "react/jsx-runtime" || bareSpec === "react/jsx-dev-runtime") {
      return { url: VIRTUAL_JSX_RUNTIME_URL, shortCircuit: true };
    }
    throw err;
  }
}

export function resilientLoadHook(
  url: string,
  context: { format?: string | null },
  nextLoad: (u: string, ctx?: any) => any,
): any {
  if (url === VIRTUAL_JSX_RUNTIME_URL) {
    return { format: "module", shortCircuit: true, source: VIRTUAL_JSX_RUNTIME_SOURCE };
  }
  if (!url.startsWith("file:")) {
    return nextLoad(url, context);
  }

  const parsed = new URL(url);
  const filePath = fileURLToPath(parsed);
  const ext = extname(filePath).toLowerCase();
  const probeSym = parsed.searchParams.get("__jeito_probe");

  if (STYLE_EXTENSIONS.has(ext) || BINARY_ASSET_EXTENSIONS.has(ext)) {
    return { format: "module", shortCircuit: true, source: createAssetStubSource(filePath) };
  }

  if (probeSym) {
    const raw = readFileSync(filePath, "utf8");
    const cacheKey = `${filePath}:probe:${probeSym}`;
    const hit = transpileCache.get(cacheKey);
    if (hit && hit.raw === raw) return { format: "module", shortCircuit: true, source: hit.out };
    const transpiled = cacheTranspiled(cacheKey, raw, buildVirtualPrivateSymbolModule(raw, filePath, probeSym));
    return { format: "module", shortCircuit: true, source: transpiled };
  }

  if (ext === ".tsx" || ext === ".jsx") {
    const raw = readFileSync(filePath, "utf8");
    const cacheKey = `${filePath}:tsx`;
    const hit = transpileCache.get(cacheKey);
    if (hit && hit.raw === raw) return { format: "module", shortCircuit: true, source: hit.out };
    const transpiled = cacheTranspiled(cacheKey, raw, transpileTsxSource(raw, filePath));
    return { format: "module", shortCircuit: true, source: transpiled };
  }

  // Handle .ts/.mts/.cts files with enums / namespaces / parameter properties or cache-busted ?__jeito_t= / ?__jeito_m=
  if (
    (ext === ".ts" || ext === ".mts" || ext === ".cts")
    && (
      ext === ".cts"
      || parsed.searchParams.has("__jeito_t")
      || parsed.searchParams.has("__jeito_m")
      || context?.format === "module-typescript"
      || context?.format === "commonjs-typescript"
    )
  ) {
    const raw = readFileSync(filePath, "utf8");
    const outFormat = ext === ".cts" ? "commonjs" : "module";
    const cacheKey = `${filePath}:ts:${outFormat}`;
    const hit = transpileCache.get(cacheKey);
    if (hit && hit.raw === raw) return { format: outFormat, shortCircuit: true, source: hit.out };
    const transpiled = cacheTranspiled(cacheKey, raw, fastTranspileSource(raw, filePath));
    return { format: outFormat, shortCircuit: true, source: transpiled };
  }
  return nextLoad(url, context);
}

/** Install the resilient ESM loader synchronously in the current Node 24 process (<1ms). */
export function installResilientLoader(cwd?: string): boolean {
  if (cwd) defaultLoaderCwd = resolve(cwd);
  if (loaderInstalled) return true;
  const registerHooks = (nodeModule as any).registerHooks;
  if (typeof registerHooks === "function") {
    registerHooks({
      resolve: resilientResolveHook,
      load: resilientLoadHook,
    });
    loaderInstalled = true;
    return true;
  }
  return false;
}

// ---------- probe("path::sym", inputs) Evaluator ----------

export interface ProbeInvariantSpec {
  gen: ((index: number) => unknown) | string;
  runs?: number;
  expect: ((output: unknown, input: unknown, index: number) => unknown) | string;
  spread?: boolean;
}

export interface ProbeResult {
  ok: boolean;
  mode: "rows" | "invariant";
  target: string;
  path: string;
  symbol: string;
  exported: boolean;
  durationMs: number;
  passed: number;
  failed: number;
  runs?: number;
  singleArrayInput?: boolean;
  results?: Array<{ index: number; input: unknown; output?: unknown; ok: boolean; error?: string }>;
  counterexample?: { runIndex: number; input: unknown; output?: unknown; error?: string };
  error?: string;
}

const KNOWN_PROBE_OPTION_KEYS = new Set([
  "cwd",
  "spread",
  "timeoutMs",
  "exportName",
  "resolveBareSymbol",
  "singleInvocation",
]);

function isPlainObject(val: unknown): val is Record<string, unknown> {
  if (!val || typeof val !== "object" || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

export function isProbeOptionsObject(val: unknown, allowEmpty = false): val is Record<string, unknown> {
  if (!isPlainObject(val)) return false;
  const keys = Object.keys(val);
  if (keys.length === 0) return allowEmpty;
  return keys.every((k) => KNOWN_PROBE_OPTION_KEYS.has(k));
}

/**
 * Normalize variadic `probe(target, ...rest)` arguments:
 * - `probe("calc.ts::computePrice", 150, 3)` -> single positional invocation with args `[150, 3]`
 * - `probe("calc.ts::computePrice", [[150, 3]], { cwd })` -> rows + options
 * - `probe("calc.ts::computePrice", { gen, expect }, { cwd })` -> invariant + options
 */
export function normalizeProbeCallArgs(rest: unknown[]): { inputs: unknown; opts: Record<string, unknown> } {
  if (rest.length === 0) return { inputs: [], opts: {} };
  if (rest.length === 1) return { inputs: rest[0], opts: {} };
  if (rest.length === 2) {
    const [first, second] = rest;
    if (second === undefined) return { inputs: first, opts: {} };
    const firstIsCollectionOrInvariant =
      Array.isArray(first)
      || (isPlainObject(first) && ("gen" in first || "expect" in first));
    if (isProbeOptionsObject(second, firstIsCollectionOrInvariant)) {
      return { inputs: first, opts: second };
    }
    return { inputs: [first, second], opts: { spread: true, singleInvocation: true } };
  }
  const last = rest[rest.length - 1];
  if (isProbeOptionsObject(last, false)) {
    return {
      inputs: rest.slice(0, -1),
      opts: { ...last, spread: true, singleInvocation: true },
    };
  }
  return { inputs: rest, opts: { spread: true, singleInvocation: true } };
}

function parseProbeTarget(spec: string, cwd: string): { absPath: string; relPath: string; symbol: string } {
  const raw = String(spec ?? "").trim();
  let rawPath = "";
  let symbol = "";
  const sepIdx = raw.lastIndexOf("::");
  if (sepIdx > 0 && sepIdx < raw.length - 2) {
    rawPath = raw.slice(0, sepIdx).trim();
    symbol = raw.slice(sepIdx + 2).trim();
  } else {
    const qIdx = raw.indexOf("?");
    if (qIdx > 0) {
      const params = new URLSearchParams(raw.slice(qIdx + 1));
      const querySym = (params.get("__jeito_probe") ?? "").trim();
      if (querySym) {
        rawPath = raw.slice(0, qIdx).trim();
        symbol = querySym;
      }
    }
  }
  if (!rawPath || !symbol) {
    throw new Error(`probe() target must have format "path.ts::symbol" or "path.ts?__jeito_probe=symbol", got: ${raw}`);
  }
  if (!VALID_IDENT_RE.test(symbol)) {
    throw new Error(`Invalid probe symbol name: ${symbol}`);
  }
  const absCandidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(cwd, rawPath);
  const absPath = resolveExtensionlessFile(absCandidate) ?? resolveAliasOrExtensionless(rawPath, cwd);
  if (!absPath || !existsSync(absPath)) {
    throw new Error(`probe() file not found: ${rawPath}`);
  }
  return { absPath, relPath: rawPath, symbol };
}

function compileProbeHelperFn(fnOrSource: unknown, label: string): (...args: any[]) => any {
  if (typeof fnOrSource === "function") return fnOrSource as (...args: any[]) => any;
  if (typeof fnOrSource === "string" && fnOrSource.trim()) {
    const compiled = new Function(`return (${fnOrSource.trim()})`)();
    if (typeof compiled === "function") return compiled;
  }
  throw new Error(`probe() ${label} must be a function`);
}

function invokeProbeTarget(fn: (...args: any[]) => any, input: unknown, spreadOpt?: boolean): unknown {
  if (input && typeof input === "object" && !Array.isArray(input) && "args" in (input as any) && Array.isArray((input as any).args)) {
    return fn(...(input as any).args);
  }
  if (Array.isArray(input) && (spreadOpt === true || (spreadOpt !== false && fn.length > 1))) {
    return fn(...input);
  }
  return fn(input);
}

export async function evaluateProbe(
  spec: string,
  inputsOrInvariant: unknown[] | ProbeInvariantSpec,
  opts: {
    cwd?: string;
    spread?: boolean;
    singleInvocation?: boolean;
    timeoutMs?: number;
    exportName?: string;
    resolveBareSymbol?: (symbol: string, cwd: string) => Promise<string | null>;
  } = {},
): Promise<ProbeResult> {
  const start = performance.now();
  const cwd = resolve(opts.cwd || process.cwd());
  installResilientLoader(cwd);

  let resolvedSpec = String(spec ?? "").trim();
  if (VALID_IDENT_RE.test(resolvedSpec) && typeof opts.resolveBareSymbol === "function") {
    const mapped = await opts.resolveBareSymbol(resolvedSpec, cwd);
    if (mapped) resolvedSpec = mapped;
  }
  const { absPath, relPath, symbol } = parseProbeTarget(resolvedSpec, cwd);
  const bust = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const url = `${pathToFileURL(absPath).href}?__jeito_probe=${encodeURIComponent(symbol)}&__jeito_t=${bust}`;
  const mod: any = await import(url);

  const targetVal = Object.prototype.hasOwnProperty.call(mod, "__jeito_probe_target__")
    ? mod.__jeito_probe_target__
    : Object.prototype.hasOwnProperty.call(mod, symbol)
      ? mod[symbol]
      : symbol === "default"
        ? mod.default
        : undefined;
  const exported = Boolean(mod.__jeito_probe_exported__ ?? Object.prototype.hasOwnProperty.call(mod, symbol));

  if (typeof targetVal !== "function") {
    const durationMs = Number((performance.now() - start).toFixed(2));
    return {
      ok: false,
      mode: Array.isArray(inputsOrInvariant) ? "rows" : "invariant",
      target: spec,
      path: relPath,
      symbol,
      exported,
      durationMs,
      passed: 0,
      failed: 1,
      error: targetVal === undefined
        ? `Symbol '${symbol}' not found in ${relPath}`
        : `Symbol '${symbol}' in ${relPath} is not callable (got ${typeof targetVal})`,
    };
  }

  // Mode B: { gen, runs, expect } invariant check
  if (!opts.singleInvocation && inputsOrInvariant && typeof inputsOrInvariant === "object" && !Array.isArray(inputsOrInvariant)) {
    const inv = inputsOrInvariant as ProbeInvariantSpec;
    const genFn = compileProbeHelperFn(inv.gen, "gen");
    const expectFn = compileProbeHelperFn(inv.expect, "expect");
    const runs = Math.max(1, Math.min(2000, Math.floor(Number(inv.runs) || 25)));
    const spread = inv.spread ?? opts.spread;

    let passed = 0;
    for (let i = 0; i < runs; i++) {
      let input: unknown;
      let output: unknown;
      try {
        input = await genFn(i);
        output = await invokeProbeTarget(targetVal, input, spread);
        const verdict = await expectFn(output, input, i);
        if (verdict === false) {
          const durationMs = Number((performance.now() - start).toFixed(2));
          return {
            ok: false,
            mode: "invariant",
            target: spec,
            path: relPath,
            symbol,
            exported,
            durationMs,
            runs,
            passed,
            failed: 1,
            counterexample: { runIndex: i, input, output, error: "expect() returned false" },
          };
        }
        passed++;
      } catch (err) {
        const durationMs = Number((performance.now() - start).toFixed(2));
        return {
          ok: false,
          mode: "invariant",
          target: spec,
          path: relPath,
          symbol,
          exported,
          durationMs,
          runs,
          passed,
          failed: 1,
          counterexample: {
            runIndex: i,
            input,
            output,
            error: err instanceof Error ? err.message : String(err),
          },
        };
      }
    }
    const durationMs = Number((performance.now() - start).toFixed(2));
    return {
      ok: true,
      mode: "invariant",
      target: spec,
      path: relPath,
      symbol,
      exported,
      durationMs,
      runs,
      passed,
      failed: 0,
    };
  }

  // Mode A: Array of input rows
  const isFlatMultiArgTuple =
    !opts.singleInvocation
    &&
    Array.isArray(inputsOrInvariant)
    && inputsOrInvariant.length > 1
    && opts.spread !== false
    && (opts.spread === true || targetVal.length > 1)
    && inputsOrInvariant.every(
      (el) => !Array.isArray(el) && !(el !== null && typeof el === "object" && "args" in (el as Record<string, unknown>)),
    );
  const rows = opts.singleInvocation
    ? [inputsOrInvariant]
    : Array.isArray(inputsOrInvariant)
      ? (isFlatMultiArgTuple ? [inputsOrInvariant] : inputsOrInvariant)
      : [inputsOrInvariant];
  const canTrySingleArrayFallback =
    !opts.singleInvocation
    && !isFlatMultiArgTuple
    && opts.spread !== true
    && Array.isArray(inputsOrInvariant)
    && inputsOrInvariant.length > 0
    && targetVal.length === 1
    && inputsOrInvariant.every(
      (el) => !Array.isArray(el) && !(el !== null && typeof el === "object" && "args" in (el as Record<string, unknown>) && "expect" in (el as Record<string, unknown>)),
    );
  const results: Array<{ index: number; input: unknown; output?: unknown; ok: boolean; error?: string }> = [];
  let passed = 0;
  let failed = 0;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const hasExpect = Boolean(row && typeof row === "object" && !Array.isArray(row) && "args" in (row as any) && "expect" in (row as any));
    try {
      const output = await invokeProbeTarget(targetVal, row, opts.spread);
      let rowOk = true;
      let rowErr: string | undefined;
      if (hasExpect) {
        const expected = (row as any).expect;
        if (typeof expected === "function") {
          const check = await expected(output);
          if (check === false) {
            rowOk = false;
            rowErr = `expect predicate failed for output ${JSON.stringify(output)}`;
          }
        } else if (!isDeepStrictEqual(output, expected)) {
          rowOk = false;
          rowErr = `expected ${JSON.stringify(expected)}, got ${JSON.stringify(output)}`;
        }
      }
      if (rowOk) passed++;
      else failed++;
      results.push({ index: i, input: row, output, ok: rowOk, ...(rowErr ? { error: rowErr } : {}) });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (
        i === 0
        && canTrySingleArrayFallback
        && (err instanceof TypeError || /\bTypeError\b/.test(errMsg))
        && /is not a function/i.test(errMsg)
      ) {
        try {
          const singleOutput = await targetVal(inputsOrInvariant);
          const durationMs = Number((performance.now() - start).toFixed(2));
          return {
            ok: true,
            mode: "rows",
            singleArrayInput: true,
            target: spec,
            path: relPath,
            symbol,
            exported,
            durationMs,
            passed: 1,
            failed: 0,
            results: [{ index: 0, input: inputsOrInvariant, output: singleOutput, ok: true }],
          };
        } catch {
          // Fall through and report original scalar-row errors if single-array retry also fails.
        }
      }
      failed++;
      results.push({
        index: i,
        input: row,
        ok: false,
        error: errMsg,
      });
    }
  }

  const durationMs = Number((performance.now() - start).toFixed(2));
  return {
    ok: failed === 0,
    mode: "rows",
    target: spec,
    path: relPath,
    symbol,
    exported,
    durationMs,
    passed,
    failed,
    results,
  };
}

// ---------- Saved Continuous Probes (`cm-probes.json`) ----------

export interface SavedProbeRecord {
  name: string;
  source: string;
  cwd?: string;
  timeoutMs: number;
  updatedAt: number;
}

export interface SavedProbeRunItem {
  name: string;
  ok: boolean;
  durationMs: number;
  error?: string;
}

export interface SavedProbeRunSummary {
  ok: boolean;
  total: number;
  passed: number;
  failed: number;
  results: SavedProbeRunItem[];
  summaryLine: string;
}

function validateProbeName(name: string): string {
  const clean = String(name ?? "").trim();
  if (!clean || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(clean)) {
    throw new Error(`Invalid probe name '${clean}': use 1-64 alphanumeric/._- characters`);
  }
  return clean;
}

export function probesFilePathForDir(stateDir: string): string {
  return join(stateDir, PROBE_STORE_FILE);
}

export function loadSavedProbes(stateDir: string): SavedProbeRecord[] {
  const filePath = probesFilePathForDir(stateDir);
  if (!existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    const list = Array.isArray(parsed?.probes) ? parsed.probes : [];
    return list.filter((p: any) => p && typeof p.name === "string" && typeof p.source === "string");
  } catch {
    return [];
  }
}

function writeSavedProbesAtomic(stateDir: string, probes: SavedProbeRecord[]): void {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const filePath = probesFilePathForDir(stateDir);
  const tmp = join(stateDir, `.cm-probes-${randomUUID().slice(0, 8)}.tmp`);
  try {
    writeFileSync(tmp, JSON.stringify({ version: 1, probes }, null, 2), { encoding: "utf8", mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, filePath);
  } catch (err) {
    try { unlinkSync(tmp); } catch {}
    throw err;
  }
}

function validateSavedProbeSourceWithoutExecution(validName: string, source: string): void {
  // Parse syntax with V8 without executing a single instruction
  new Function("probe", "cwd", `return (${source})`);
  // Verify via TS AST that the expression itself is a function or arrow function (never an IIFE)
  const sf = ts.createSourceFile("saved-probe.js", `const __p = (${source});`, ts.ScriptTarget.ESNext, true);
  const stmt = sf.statements[0];
  if (!stmt || !ts.isVariableStatement(stmt) || stmt.declarationList.declarations.length !== 1) {
    throw new Error(`probe.save('${validName}'): source must evaluate to a function`);
  }
  let init: ts.Expression | undefined = stmt.declarationList.declarations[0]!.initializer;
  while (init && ts.isParenthesizedExpression(init)) init = init.expression;
  if (!init || (!ts.isArrowFunction(init) && !ts.isFunctionExpression(init))) {
    throw new Error(`probe.save('${validName}'): source must evaluate to a function`);
  }
}

export function saveContinuousProbe(
  stateDir: string,
  name: string,
  fnOrSource: unknown,
  opts: { cwd?: string; timeoutMs?: number } = {},
): { ok: true; name: string; count: number; path: string } {
  const validName = validateProbeName(name);
  const source = typeof fnOrSource === "function" ? fnOrSource.toString() : String(fnOrSource ?? "").trim();
  if (!source) throw new Error("probe.save requires a function or function source string");
  validateSavedProbeSourceWithoutExecution(validName, source);
  const timeoutMs = Math.max(20, Math.min(MAX_SAVED_PROBE_TIMEOUT_MS, Math.floor(Number(opts.timeoutMs) || DEFAULT_SAVED_PROBE_TIMEOUT_MS)));
  const filePath = probesFilePathForDir(stateDir);
  const count = withFileLock(filePath, () => {
    const existing = loadSavedProbes(stateDir).filter((p) => p.name !== validName);
    existing.push({
      name: validName,
      source,
      ...(opts.cwd ? { cwd: resolve(opts.cwd) } : {}),
      timeoutMs,
      updatedAt: Date.now(),
    });
    writeSavedProbesAtomic(stateDir, existing);
    return existing.length;
  });
  return { ok: true, name: validName, count, path: filePath };
}

export function removeContinuousProbe(stateDir: string, name: string): { ok: boolean; name: string; removed: boolean; count: number } {
  const validName = validateProbeName(name);
  const filePath = probesFilePathForDir(stateDir);
  const { removed, count } = withFileLock(filePath, () => {
    const before = loadSavedProbes(stateDir);
    const after = before.filter((p) => p.name !== validName);
    const didRemove = after.length !== before.length;
    if (didRemove) writeSavedProbesAtomic(stateDir, after);
    return { removed: didRemove, count: after.length };
  });
  return { ok: true, name: validName, removed, count };
}

export function formatSavedProbesSummaryLine(results: SavedProbeRunItem[]): string {
  const total = results.length;
  if (total === 0) return "";
  const failures = results.filter((r) => !r.ok);
  if (failures.length === 0) {
    return `[Probes: ${total}/${total} PASS]`;
  }
  const details = failures.map((f) => `${f.name} failed: ${f.error || "returned false"}`).join("; ");
  return `[Probe REGRESSION: ${details}]`;
}

const SAVED_PROBE_WORKER_SCRIPT = String.raw`
"use strict";
const { parentPort, workerData } = require("node:worker_threads");
const nodeModule = require("node:module");
const { existsSync, readFileSync, statSync } = require("node:fs");
const { dirname, extname, isAbsolute, resolve } = require("node:path");
const { fileURLToPath, pathToFileURL } = require("node:url");
const { isDeepStrictEqual } = require("node:util");

const STYLE_EXTS = new Set([".css", ".scss", ".sass", ".less", ".styl"]);
const ASSET_EXTS = new Set([
  ".svg", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".avif",
  ".woff", ".woff2", ".ttf", ".eot", ".otf", ".mp4", ".webm", ".mp3", ".wav", ".pdf",
]);
const VIRTUAL_JSX_URL = "jeito-virtual://react/jsx-runtime";
const VIRTUAL_JSX_SRC = [
  "export const Fragment = Symbol.for('react.fragment');",
  "export function jsx(type, props, key) { return { $$typeof: Symbol.for('react.transitional.element'), type, key: key ?? null, props: props ?? {} }; }",
  "export const jsxs = jsx;",
  "export const jsxDEV = jsx;",
  "export default { Fragment, jsx, jsxs, jsxDEV };",
].join("\n");
const VALID_IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

const ctrl = new Int32Array(workerData.sab, 0, 2);
const payload = new Uint8Array(workerData.sab, 8);

function hostRpc(req) {
  Atomics.store(ctrl, 0, 0);
  parentPort.postMessage({ __rpc: true, ...req });
  const waitStatus = Atomics.wait(ctrl, 0, 0, workerData.totalBudgetMs + 500);
  if (waitStatus === "timed-out") throw new Error("probe loader RPC timed out");
  const status = Atomics.load(ctrl, 0);
  const len = Atomics.load(ctrl, 1);
  const raw = len > 0 ? Buffer.from(payload.buffer, payload.byteOffset, len).toString("utf8") : "";
  const parsed = raw ? JSON.parse(raw) : {};
  if (status === 2) throw new Error(parsed.error || "probe loader RPC failed");
  return parsed.value;
}

let currentLoaderCwd = workerData.defaultCwd || process.cwd();

function extractBust(parentURL) {
  if (!parentURL || !parentURL.startsWith("file:")) return null;
  try { return new URL(parentURL).searchParams.get("__jeito_t") || null; } catch { return null; }
}

function decorateUrl(urlStr, parentBust) {
  if (!urlStr.startsWith("file:")) return urlStr;
  try {
    const u = new URL(urlStr);
    const fp = fileURLToPath(u);
    if (fp.includes("/node_modules/") || fp.includes("\\node_modules\\")) return urlStr;
    if (parentBust && !u.searchParams.has("__jeito_t")) u.searchParams.set("__jeito_t", parentBust);
    if (!u.searchParams.has("__jeito_m")) {
      try {
        const st = statSync(fp);
        if (st.isFile()) u.searchParams.set("__jeito_m", st.mtimeMs + ":" + st.size);
      } catch {}
    }
    return u.href;
  } catch { return urlStr; }
}

if (typeof nodeModule.registerHooks === "function") {
  nodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === VIRTUAL_JSX_URL) return { url: VIRTUAL_JSX_URL, shortCircuit: true };
      const qIdx = specifier.indexOf("?");
      const query = qIdx >= 0 ? specifier.slice(qIdx) : "";
      const bareSpec = qIdx >= 0 ? specifier.slice(0, qIdx) : specifier;
      if (nodeModule.isBuiltin(bareSpec)) return nextResolve(specifier, context);
      const parentBust = extractBust(context && context.parentURL);
      const parentDir = context && context.parentURL && context.parentURL.startsWith("file:")
        ? dirname(fileURLToPath(context.parentURL))
        : currentLoaderCwd;
      const rawExt = extname(bareSpec).toLowerCase();
      if (STYLE_EXTS.has(rawExt) || ASSET_EXTS.has(rawExt)) {
        const assetPath = hostRpc({ op: "resolveAlias", specifier: bareSpec, parentDir });
        if (assetPath) return { url: decorateUrl(pathToFileURL(assetPath).href + query, parentBust), shortCircuit: true };
      }
      const isRelOrAbs = bareSpec.startsWith("./") || bareSpec.startsWith("../") || bareSpec === "." || bareSpec === ".." || isAbsolute(bareSpec);
      const resolvedPath = hostRpc({ op: "resolveAlias", specifier: bareSpec, parentDir });
      if (resolvedPath) {
        const rExt = extname(resolvedPath).toLowerCase();
        if (!isRelOrAbs || !existsSync(resolve(parentDir, bareSpec)) || STYLE_EXTS.has(rExt) || ASSET_EXTS.has(rExt) || rExt === ".tsx" || rExt === ".jsx") {
          return { url: decorateUrl(pathToFileURL(resolvedPath).href + query, parentBust), shortCircuit: true };
        }
      }
      try {
        const res = nextResolve(specifier, context);
        if (res && typeof res.url === "string" && res.url.startsWith("file:")) {
          const dec = decorateUrl(res.url, parentBust);
          if (dec !== res.url) return { ...res, url: dec };
        }
        return res;
      } catch (err) {
        if (resolvedPath) return { url: decorateUrl(pathToFileURL(resolvedPath).href + query, parentBust), shortCircuit: true };
        if (bareSpec === "react/jsx-runtime" || bareSpec === "react/jsx-dev-runtime") {
          return { url: VIRTUAL_JSX_URL, shortCircuit: true };
        }
        throw err;
      }
    },
    load(url, context, nextLoad) {
      if (url === VIRTUAL_JSX_URL) return { format: "module", shortCircuit: true, source: VIRTUAL_JSX_SRC };
      if (!url.startsWith("file:")) return nextLoad(url, context);
      const parsed = new URL(url);
      const filePath = fileURLToPath(parsed);
      const ext = extname(filePath).toLowerCase();
      const probeSym = parsed.searchParams.get("__jeito_probe");
      if (STYLE_EXTS.has(ext) || ASSET_EXTS.has(ext)) {
        return { format: "module", shortCircuit: true, source: hostRpc({ op: "assetStub", filePath }) };
      }
      if (probeSym) {
        const raw = readFileSync(filePath, "utf8");
        const out = hostRpc({ op: "buildPrivate", source: raw, filePath, symName: probeSym });
        return { format: "module", shortCircuit: true, source: out };
      }
      if (ext === ".tsx" || ext === ".jsx") {
        const raw = readFileSync(filePath, "utf8");
        const out = hostRpc({ op: "transpileTsx", source: raw, filePath });
        return { format: "module", shortCircuit: true, source: out };
      }
      if ((ext === ".ts" || ext === ".mts") && (parsed.searchParams.has("__jeito_t") || parsed.searchParams.has("__jeito_m") || (context && context.format === "module-typescript"))) {
        const raw = readFileSync(filePath, "utf8");
        const out = hostRpc({ op: "fastTranspile", source: raw, filePath });
        return { format: "module", shortCircuit: true, source: out };
      }
      return nextLoad(url, context);
    },
  });
}

function invokeTarget(fn, input, spreadOpt) {
  if (input && typeof input === "object" && !Array.isArray(input) && "args" in input && Array.isArray(input.args)) {
    return fn(...input.args);
  }
  if (Array.isArray(input) && (spreadOpt === true || (spreadOpt !== false && fn.length > 1))) {
    return fn(...input);
  }
  return fn(input);
}

function compileHelper(fnOrSrc, label) {
  if (typeof fnOrSrc === "function") return fnOrSrc;
  if (typeof fnOrSrc === "string" && fnOrSrc.trim()) {
    const c = new Function("return (" + fnOrSrc.trim() + ")")();
    if (typeof c === "function") return c;
  }
  throw new Error("probe() " + label + " must be a function");
}

async function evaluateProbeInWorker(spec, inputsOrInvariant, opts) {
  const start = performance.now();
  const cwd = resolve((opts && opts.cwd) || currentLoaderCwd);
  currentLoaderCwd = cwd;
  const raw = String(spec ?? "").trim();
  const sepIdx = raw.lastIndexOf("::");
  if (sepIdx <= 0 || sepIdx === raw.length - 2) throw new Error('probe() target must have format "path.ts::symbol", got: ' + raw);
  const rawPath = raw.slice(0, sepIdx).trim();
  const symbol = raw.slice(sepIdx + 2).trim();
  if (!VALID_IDENT.test(symbol)) throw new Error("Invalid probe symbol name: " + symbol);
  const absPath = hostRpc({ op: "resolveProbeTarget", rawPath, cwd });
  if (!absPath || !existsSync(absPath)) throw new Error("probe() file not found: " + rawPath);
  const bust = Date.now() + "-" + Math.random().toString(36).slice(2, 8);
  const url = pathToFileURL(absPath).href + "?__jeito_probe=" + encodeURIComponent(symbol) + "&__jeito_t=" + bust;
  const mod = await import(url);
  const targetVal = Object.prototype.hasOwnProperty.call(mod, "__jeito_probe_target__")
    ? mod.__jeito_probe_target__
    : Object.prototype.hasOwnProperty.call(mod, symbol)
      ? mod[symbol]
      : symbol === "default"
        ? mod.default
        : undefined;
  const exported = Boolean(mod.__jeito_probe_exported__ ?? Object.prototype.hasOwnProperty.call(mod, symbol));
  if (typeof targetVal !== "function") {
    return {
      ok: false,
      mode: Array.isArray(inputsOrInvariant) ? "rows" : "invariant",
      target: spec, path: rawPath, symbol, exported,
      durationMs: Number((performance.now() - start).toFixed(2)),
      passed: 0, failed: 1,
      error: targetVal === undefined ? ("Symbol '" + symbol + "' not found in " + rawPath) : ("Symbol '" + symbol + "' in " + rawPath + " is not callable"),
    };
  }
  if (inputsOrInvariant && typeof inputsOrInvariant === "object" && !Array.isArray(inputsOrInvariant)) {
    const genFn = compileHelper(inputsOrInvariant.gen, "gen");
    const expectFn = compileHelper(inputsOrInvariant.expect, "expect");
    const runs = Math.max(1, Math.min(2000, Math.floor(Number(inputsOrInvariant.runs) || 25)));
    const spread = inputsOrInvariant.spread ?? (opts && opts.spread);
    let passed = 0;
    for (let i = 0; i < runs; i++) {
      let input, output;
      try {
        input = await genFn(i);
        output = await invokeTarget(targetVal, input, spread);
        const verdict = await expectFn(output, input, i);
        if (verdict === false) {
          return { ok: false, mode: "invariant", target: spec, path: rawPath, symbol, exported, durationMs: Number((performance.now() - start).toFixed(2)), runs, passed, failed: 1, counterexample: { runIndex: i, input, output, error: "expect() returned false" } };
        }
        passed++;
      } catch (err) {
        return { ok: false, mode: "invariant", target: spec, path: rawPath, symbol, exported, durationMs: Number((performance.now() - start).toFixed(2)), runs, passed, failed: 1, counterexample: { runIndex: i, input, output, error: err instanceof Error ? err.message : String(err) } };
      }
    }
    return { ok: true, mode: "invariant", target: spec, path: rawPath, symbol, exported, durationMs: Number((performance.now() - start).toFixed(2)), runs, passed, failed: 0 };
  }
  const rows = Array.isArray(inputsOrInvariant) ? inputsOrInvariant : [inputsOrInvariant];
  const results = [];
  let passed = 0, failed = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const hasExpect = Boolean(row && typeof row === "object" && !Array.isArray(row) && "args" in row && "expect" in row);
    try {
      const output = await invokeTarget(targetVal, row, opts && opts.spread);
      let rowOk = true, rowErr;
      if (hasExpect) {
        const expected = row.expect;
        if (typeof expected === "function") {
          const check = await expected(output);
          if (check === false) { rowOk = false; rowErr = "expect predicate failed for output " + JSON.stringify(output); }
        } else if (!isDeepStrictEqual(output, expected)) {
          rowOk = false; rowErr = "expected " + JSON.stringify(expected) + ", got " + JSON.stringify(output);
        }
      }
      if (rowOk) passed++; else failed++;
      results.push({ index: i, input: row, output, ok: rowOk, ...(rowErr ? { error: rowErr } : {}) });
    } catch (err) {
      failed++;
      results.push({ index: i, input: row, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { ok: failed === 0, mode: "rows", target: spec, path: rawPath, symbol, exported, durationMs: Number((performance.now() - start).toFixed(2)), passed, failed, results };
}

(async () => {
  parentPort.postMessage({ __ready: true });
  for (const rec of workerData.probes) {
    const probeCwd = resolve(workerData.cwdOverride || rec.cwd || workerData.defaultCwd || process.cwd());
    currentLoaderCwd = probeCwd;
    const localProbe = (spec, inputs, pOpts) =>
      evaluateProbeInWorker(spec, inputs, { cwd: probeCwd, ...(pOpts && typeof pOpts === "object" ? pOpts : {}) });
    const started = performance.now();
    try {
      const fn = new Function("probe", "cwd", "return (" + rec.source + ")")(localProbe, probeCwd);
      if (typeof fn !== "function") throw new Error("saved probe did not evaluate to a function");
      const verdict = await Promise.resolve().then(() => fn(localProbe));
      const durationMs = Number((performance.now() - started).toFixed(2));
      if (verdict === false) {
        parentPort.postMessage({ __probeResult: { name: rec.name, ok: false, durationMs, error: "returned false" } });
      } else if (verdict && typeof verdict === "object" && verdict.ok === false) {
        const errText = verdict.error || (verdict.counterexample ? "counterexample=" + JSON.stringify(verdict.counterexample) : "probe returned ok:false");
        parentPort.postMessage({ __probeResult: { name: rec.name, ok: false, durationMs, error: String(errText) } });
      } else {
        parentPort.postMessage({ __probeResult: { name: rec.name, ok: true, durationMs } });
      }
    } catch (err) {
      const durationMs = Number((performance.now() - started).toFixed(2));
      parentPort.postMessage({ __probeResult: { name: rec.name, ok: false, durationMs, error: err instanceof Error ? err.message : String(err) } });
    }
  }
  parentPort.postMessage({ __done: true });
})().catch((err) => {
  parentPort.postMessage({ __fatal: err instanceof Error ? err.message : String(err) });
});
`;

const WORKER_RPC_SAB_BYTES = 4 * 1024 * 1024;

export async function runSavedProbes(
  stateDir: string,
  opts: { cwd?: string; timeoutMs?: number } = {},
): Promise<SavedProbeRunSummary> {
  const probes = loadSavedProbes(stateDir);
  if (probes.length === 0) {
    return { ok: true, total: 0, passed: 0, failed: 0, results: [], summaryLine: "" };
  }

  const maxProbeTimeout = Math.max(...probes.map((p) => Number(p.timeoutMs) || DEFAULT_SAVED_PROBE_TIMEOUT_MS));
  const totalBudgetMs = Math.max(
    20,
    Math.min(MAX_SAVED_PROBE_TIMEOUT_MS, Math.floor(Number(opts.timeoutMs) || maxProbeTimeout || DEFAULT_SAVED_PROBE_TIMEOUT_MS)),
  );
  const defaultCwd = resolve(opts.cwd || process.cwd());
  const sab = new SharedArrayBuffer(8 + WORKER_RPC_SAB_BYTES);
  const ctrl = new Int32Array(sab, 0, 2);
  const payloadBuf = new Uint8Array(sab, 8);
  const resultsByName = new Map<string, SavedProbeRunItem>();
  const startedAll = performance.now();

  await new Promise<void>((resolveRun) => {
    let settled = false;
    let timedOut = false;
    let fatalError: string | undefined;

    const worker = new Worker(SAVED_PROBE_WORKER_SCRIPT, {
      eval: true,
      execArgv: ["--no-warnings"],
      workerData: {
        sab,
        probes,
        cwdOverride: opts.cwd ? resolve(opts.cwd) : undefined,
        defaultCwd,
        totalBudgetMs,
      },
    });

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate().catch(() => {});
      const elapsed = Number((performance.now() - startedAll).toFixed(2));
      for (const rec of probes) {
        if (!resultsByName.has(rec.name)) {
          resultsByName.set(rec.name, {
            name: rec.name,
            ok: false,
            durationMs: elapsed,
            error: timedOut
              ? `timed out after ${totalBudgetMs}ms`
              : (fatalError || "probe worker exited before completing"),
          });
        }
      }
      resolveRun();
    };

    let timer = setTimeout(() => {
      timedOut = true;
      finish();
    }, Math.max(totalBudgetMs + 1000, 1500));
    timer.unref?.();

    worker.on("message", (msg: any) => {
      if (!msg || typeof msg !== "object") return;
      if (msg.__ready) {
        clearTimeout(timer);
        timer = setTimeout(() => {
          timedOut = true;
          finish();
        }, totalBudgetMs);
        timer.unref?.();
        return;
      }
      if (msg.__rpc) {
        let status = 1;
        let outObj: { value?: unknown; error?: string };
        try {
          let value: unknown;
          if (msg.op === "resolveAlias") {
            value = resolveAliasOrExtensionless(String(msg.specifier ?? ""), String(msg.parentDir ?? defaultCwd));
          } else if (msg.op === "resolveProbeTarget") {
            const rawPath = String(msg.rawPath ?? "");
            const targetCwd = String(msg.cwd ?? defaultCwd);
            const absCandidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(targetCwd, rawPath);
            value = resolveExtensionlessFile(absCandidate) ?? resolveAliasOrExtensionless(rawPath, targetCwd);
          } else if (msg.op === "assetStub") {
            value = createAssetStubSource(String(msg.filePath ?? ""));
          } else if (msg.op === "buildPrivate") {
            value = buildVirtualPrivateSymbolModule(String(msg.source ?? ""), String(msg.filePath ?? ""), String(msg.symName ?? ""));
          } else if (msg.op === "transpileTsx") {
            value = transpileTsxSource(String(msg.source ?? ""), String(msg.filePath ?? ""));
          } else if (msg.op === "fastTranspile") {
            value = fastTranspileSource(String(msg.source ?? ""), String(msg.filePath ?? ""));
          } else {
            throw new Error(`Unsupported probe worker RPC op: ${String(msg.op)}`);
          }
          outObj = { value };
        } catch (err) {
          status = 2;
          outObj = { error: err instanceof Error ? err.message : String(err) };
        }
        try {
          const encoded = Buffer.from(JSON.stringify(outObj), "utf8");
          if (encoded.byteLength > payloadBuf.byteLength) {
            const errEncoded = Buffer.from(JSON.stringify({ error: "Transpiled probe module exceeds 4MB worker RPC buffer" }), "utf8");
            payloadBuf.set(errEncoded);
            Atomics.store(ctrl, 1, errEncoded.byteLength);
            Atomics.store(ctrl, 0, 2);
          } else {
            payloadBuf.set(encoded);
            Atomics.store(ctrl, 1, encoded.byteLength);
            Atomics.store(ctrl, 0, status);
          }
          Atomics.notify(ctrl, 0, 1);
        } catch {}
        return;
      }
      if (msg.__probeResult && typeof msg.__probeResult.name === "string") {
        resultsByName.set(msg.__probeResult.name, msg.__probeResult as SavedProbeRunItem);
        return;
      }
      if (msg.__fatal) {
        fatalError = String(msg.__fatal);
        finish();
        return;
      }
      if (msg.__done) {
        finish();
      }
    });
    worker.on("error", (err) => {
      fatalError = err instanceof Error ? err.message : String(err);
      finish();
    });
    worker.on("exit", () => {
      finish();
    });
  });

  const results = probes.map((rec) => resultsByName.get(rec.name)!);
  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  return {
    ok: failed === 0,
    total: results.length,
    passed,
    failed,
    results,
    summaryLine: formatSavedProbesSummaryLine(results),
  };
}
