// Unified <1ms TypeScript AST pre-compiler for jeito codemode:
// - Extracts top-level variable bindings (const/let/var + destructuring) and splices 0-newline __nb capture
//   strictly before trailing // comments (1:1 stack-trace line parity).
// - Computes accurate lexical free identifiers (skipping property names, declarations, labels, and TS types).
// - Extracts top-level `export [async] function f(...)` and `export const f = (...) => ...` helpers with
//   0-newline `export` keyword erasure and dependent static import capture (including `node:*` detection).
// - Falls back gracefully when `typescript` is unavailable.
import { createRequire } from "node:module";
import type * as TS from "typescript";

type TsModule = typeof TS;
let cachedTs: TsModule | null | undefined;

function loadTypeScript(): TsModule | null {
  if (cachedTs !== undefined) return cachedTs;
  try {
    const req = createRequire(import.meta.url);
    const mod = req("typescript") as TsModule;
    cachedTs = mod && typeof mod.createSourceFile === "function" ? mod : null;
  } catch {
    cachedTs = null;
  }
  return cachedTs;
}

/** Built-in JS/Node/Web & jeito globals that must NEVER be captured into __nb or shadowed by helpers. */
export const NOTEBOOK_GLOBAL_DENYLIST: ReadonlySet<string> = new Set([
  // Explicit Node/Web & jeito codemode globals
  "fs", "path", "url", "crypto", "process", "Buffer", "fetch", "console",
  "read", "grep", "find", "ls", "refs", "diff", "sh", "batch", "docs_search", "tools",
  "edit", "write", "lsp_validate", "jobs", "$last",
  "git", "gh", "graph", "docs", "code", "verify", "s1", "spill", "lib",
  "tx", "store", "load", "data", "pack", "all", "text", "image",
  // Additional jeito / Pi globals
  "models", "survey", "web", "probe", "ego", "sessions", "intent", "visual", "world", "refactor", "delta", "frames",
  "ALL_TOOLS", "searchTools", "describeTool", "describeNamespace", "exit",
  "globalThis", "global", "window", "self", "undefined", "NaN", "Infinity",
  "Object", "Array", "String", "Number", "Boolean", "Symbol", "BigInt",
  "Map", "Set", "WeakMap", "WeakSet", "Promise", "Proxy", "Reflect",
  "JSON", "Math", "Date", "RegExp", "Function", "Intl",
  "Error", "TypeError", "ReferenceError", "SyntaxError", "RangeError", "URIError", "EvalError", "AggregateError",
  "URL", "URLSearchParams", "TextEncoder", "TextDecoder", "structuredClone",
  "ArrayBuffer", "SharedArrayBuffer", "DataView", "Atomics",
  "Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array",
  "Int32Array", "Uint32Array", "Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array",
  "setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "clearImmediate", "queueMicrotask",
  "AbortController", "AbortSignal", "Response", "Request", "Headers", "FormData", "Blob", "File",
  "ReadableStream", "WritableStream", "TransformStream", "Event", "EventTarget", "CustomEvent",
  "atob", "btoa", "parseInt", "parseFloat", "isNaN", "isFinite",
  "encodeURI", "decodeURI", "encodeURIComponent", "decodeURIComponent",
  "eval", "arguments", "require", "module", "exports", "__dirname", "__filename",
  // Internal jeito symbols
  "__nb", "__jeito_rt", "__jeitoTopReturn", "__jeito_sl", "__jeito_emit",
  "__jeito_kv", "__jeito_kv_large", "__jeito_flush_store", "__jeito_capture_return",
  "__jeito_flush_nb", "__jeito_nb_in", "__jeito_nb_out", "__jeito_nb_capture_carried", "__jeitoSaveReturn",
]);

/** Secret-like variable names excluded from automatic notebook persistence. */
export const NOTEBOOK_SECRET_NAME_RE = /(?:token|secret|password|apikey|api_key|auth|cookie|credential)/i;

const RESERVED_HELPER_NAMES = new Set([
  "save", "call", "list", "inspect", "remove", "get",
  "then", "toJSON", "valueOf", "constructor", "__proto__", "prototype", "toString",
]);

const PERSIST_WORKSPACE_RE = /^[ \t]*\/\/[ \t]*@persist[ \t]+workspace\b/m;
const NODE_BUILTIN_REF_RE = /(?:["'`])node:[a-z0-9_/-]+["'`]/i;

export function isDenylistedNotebookName(name: string): boolean {
  if (!name || name.startsWith("__jeito") || name.startsWith("__nb")) return true;
  if (NOTEBOOK_GLOBAL_DENYLIST.has(name)) return true;
  if (NOTEBOOK_SECRET_NAME_RE.test(name)) return true;
  return false;
}

export function isCollidingHelperName(name: string): boolean {
  if (!name || name.startsWith("__jeito") || name.startsWith("__nb")) return true;
  if (NOTEBOOK_GLOBAL_DENYLIST.has(name)) return true;
  if (RESERVED_HELPER_NAMES.has(name)) return true;
  return false;
}

export interface StaticImportInfo {
  text: string;
  specifier: string;
  bindings: string[];
  isNodeBuiltin: boolean;
  start: number;
  end: number;
}

export interface ExportedHelperDef {
  name: string;
  source: string;
  imports: string[];
  importBindings: string[];
  freeIdentifiers: string[];
  needsNode: boolean;
  scope: "session" | "workspace";
}

export interface PrecompileResult {
  code: string;
  declaredVars: string[];
  localBindings: string[];
  freeIdentifiers: string[];
  exportedHelpers: ExportedHelperDef[];
  persistWorkspace: boolean;
  staticImports: StaticImportInfo[];
  usedParser: "typescript" | "fallback";
}

interface TextEdit {
  start: number;
  end: number;
  replacement: string;
}

function applyTextEdits(source: string, edits: TextEdit[]): string {
  if (edits.length === 0) return source;
  // Sort descending by start (and descending by end for ties) so offsets never shift earlier edits.
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
  let out = source;
  for (const e of sorted) {
    out = out.slice(0, e.start) + e.replacement + out.slice(e.end);
  }
  return out;
}

function collectBindingNamesTs(ts: TsModule, name: TS.BindingName, out: string[]): void {
  if (ts.isIdentifier(name)) {
    out.push(name.text);
    return;
  }
  if (ts.isObjectBindingPattern(name)) {
    for (const el of name.elements) {
      collectBindingNamesTs(ts, el.name, out);
    }
    return;
  }
  if (ts.isArrayBindingPattern(name)) {
    for (const el of name.elements) {
      if (ts.isBindingElement(el)) {
        collectBindingNamesTs(ts, el.name, out);
      }
    }
  }
}

function collectImportBindingsTs(ts: TsModule, decl: TS.ImportDeclaration): string[] {
  const names: string[] = [];
  const clause = decl.importClause;
  if (!clause) return names;
  if (clause.isTypeOnly) return names;
  if (clause.name) names.push(clause.name.text);
  const bindings = clause.namedBindings;
  if (bindings) {
    if (ts.isNamespaceImport(bindings)) {
      names.push(bindings.name.text);
    } else if (ts.isNamedImports(bindings)) {
      for (const spec of bindings.elements) {
        if (!spec.isTypeOnly) names.push(spec.name.text);
      }
    }
  }
  return names;
}

function hasModifierTs(ts: TsModule, node: TS.Node, kind: TS.SyntaxKind): TS.Modifier | undefined {
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  if (!mods) return undefined;
  return mods.find((m) => m.kind === kind);
}

function unwrapExprForFuncCheck(ts: TsModule, expr: TS.Expression): TS.Expression {
  let cur = expr;
  while (true) {
    if (ts.isParenthesizedExpression(cur)) { cur = cur.expression; continue; }
    if (ts.isAsExpression(cur)) { cur = cur.expression; continue; }
    if (ts.isSatisfiesExpression(cur)) { cur = cur.expression; continue; }
    if (ts.isTypeAssertionExpression(cur)) { cur = cur.expression; continue; }
    break;
  }
  return cur;
}

function isFunctionLikeScopeTs(ts: TsModule, node: TS.Node): node is TS.FunctionLikeDeclaration {
  return ts.isFunctionDeclaration(node)
    || ts.isFunctionExpression(node)
    || ts.isArrowFunction(node)
    || ts.isMethodDeclaration(node)
    || ts.isGetAccessorDeclaration(node)
    || ts.isSetAccessorDeclaration(node)
    || ts.isConstructorDeclaration(node);
}

/** Collect `var` declarations hoisted into the current function / SourceFile scope (without crossing nested functions). */
function collectHoistedVarsTs(ts: TsModule, root: TS.Node, target: Set<string>): void {
  const visit = (n: TS.Node) => {
    if (n !== root && isFunctionLikeScopeTs(ts, n)) return;
    if (ts.isVariableDeclarationList(n)) {
      const isBlockScoped = (n.flags & ts.NodeFlags.Let) !== 0 || (n.flags & ts.NodeFlags.Const) !== 0;
      if (!isBlockScoped) {
        const names: string[] = [];
        for (const d of n.declarations) collectBindingNamesTs(ts, d.name, names);
        for (const nm of names) target.add(nm);
      }
    }
    ts.forEachChild(n, visit);
  };
  ts.forEachChild(root, visit);
}

/** Collect all lexical bindings owned directly by a block/statement list. */
function collectDirectLexicalBindingsTs(
  ts: TsModule,
  statements: ReadonlyArray<TS.Statement>,
  target: Set<string>,
): void {
  for (const stmt of statements) {
    if (ts.isVariableStatement(stmt)) {
      const names: string[] = [];
      for (const d of stmt.declarationList.declarations) collectBindingNamesTs(ts, d.name, names);
      for (const nm of names) target.add(nm);
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      target.add(stmt.name.text);
    } else if (ts.isClassDeclaration(stmt) && stmt.name) {
      target.add(stmt.name.text);
    } else if (ts.isEnumDeclaration(stmt)) {
      target.add(stmt.name.text);
    } else if (ts.isImportDeclaration(stmt)) {
      for (const nm of collectImportBindingsTs(ts, stmt)) target.add(nm);
    }
  }
}

/** Determine whether an Identifier node is in a non-reference position (property name, binding target, label, type, etc.). */
function isIdentifierReferenceTs(ts: TsModule, id: TS.Identifier): boolean {
  const parent = id.parent;
  if (!parent) return false;

  // Property access: `obj.prop` -> `prop` is NOT a reference (`obj` IS).
  if (ts.isPropertyAccessExpression(parent) && parent.name === id) return false;
  if (ts.isQualifiedName(parent)) return false;

  // Object literal property keys: `{ prop: val }` -> `prop` is NOT a ref; `{ shorthand }` IS a ref (unless destructuring target handled below).
  if (ts.isPropertyAssignment(parent) && parent.name === id) return false;
  if (ts.isMethodDeclaration(parent) && parent.name === id) return false;
  if (ts.isGetAccessorDeclaration(parent) && parent.name === id) return false;
  if (ts.isSetAccessorDeclaration(parent) && parent.name === id) return false;
  if (ts.isPropertyDeclaration(parent) && parent.name === id) return false;
  if (ts.isPropertySignature(parent) && parent.name === id) return false;
  if (ts.isMethodSignature(parent) && parent.name === id) return false;

  // Declaration & binding names
  if (ts.isVariableDeclaration(parent) && parent.name === id) return false;
  if (ts.isBindingElement(parent) && (parent.name === id || parent.propertyName === id)) return false;
  if (ts.isParameter(parent) && parent.name === id) return false;
  if (ts.isFunctionDeclaration(parent) && parent.name === id) return false;
  if (ts.isFunctionExpression(parent) && parent.name === id) return false;
  if (ts.isClassDeclaration(parent) && parent.name === id) return false;
  if (ts.isClassExpression(parent) && parent.name === id) return false;
  if (ts.isEnumDeclaration(parent) && parent.name === id) return false;
  if (ts.isEnumMember(parent) && parent.name === id) return false;
  if (ts.isInterfaceDeclaration(parent) && parent.name === id) return false;
  if (ts.isTypeAliasDeclaration(parent) && parent.name === id) return false;
  if (ts.isTypeParameterDeclaration(parent) && parent.name === id) return false;
  if (ts.isModuleDeclaration(parent) && parent.name === id) return false;

  // Import/export clauses
  if (ts.isImportClause(parent) && parent.name === id) return false;
  if (ts.isNamespaceImport(parent) && parent.name === id) return false;
  if (ts.isImportSpecifier(parent)) return false;
  if (ts.isNamespaceExport(parent) && parent.name === id) return false;
  if (ts.isExportSpecifier(parent)) {
    // In `export { local as exported }` (without `from`), `local` is a ref, `exported` is not.
    const exportDecl = parent.parent?.parent;
    if (exportDecl && ts.isExportDeclaration(exportDecl) && exportDecl.moduleSpecifier) return false;
    if (parent.propertyName) return parent.propertyName === id;
    return parent.name === id;
  }

  // Labels
  if (ts.isLabeledStatement(parent) && parent.label === id) return false;
  if (ts.isBreakStatement(parent) && parent.label === id) return false;
  if (ts.isContinueStatement(parent) && parent.label === id) return false;

  // Meta properties (`new.target`, `import.meta`)
  if (ts.isMetaProperty(parent)) return false;

  // JSX attribute names
  if (ts.isJsxAttribute(parent) && parent.name === id) return false;

  return true;
}

/** Collect all free value-reference identifiers within a TypeScript AST node. */
function collectFreeIdentifiersTs(ts: TsModule, root: TS.Node): string[] {
  const free = new Set<string>();
  const scopes: Array<Set<string>> = [];

  const isBound = (name: string): boolean => {
    for (let i = scopes.length - 1; i >= 0; i--) {
      if (scopes[i]!.has(name)) return true;
    }
    return false;
  };

  const withScope = (bindings: Set<string>, fn: () => void) => {
    scopes.push(bindings);
    try {
      fn();
    } finally {
      scopes.pop();
    }
  };

  const visit = (node: TS.Node): void => {
    // Skip TypeScript type-only subtrees completely
    if (
      ts.isTypeNode(node)
      || ts.isInterfaceDeclaration(node)
      || ts.isTypeAliasDeclaration(node)
      || ts.isTypeParameterDeclaration(node)
    ) {
      return;
    }
    if (ts.isImportDeclaration(node) && node.importClause?.isTypeOnly) {
      return;
    }

    // SourceFile scope
    if (ts.isSourceFile(node)) {
      const scope = new Set<string>();
      collectHoistedVarsTs(ts, node, scope);
      collectDirectLexicalBindingsTs(ts, node.statements, scope);
      withScope(scope, () => ts.forEachChild(node, visit));
      return;
    }

    // Function-like scopes (parameters + function name + hoisted vars + body lexical declarations)
    if (isFunctionLikeScopeTs(ts, node)) {
      const scope = new Set<string>();
      if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) && node.name) {
        scope.add(node.name.text);
      }
      for (const param of node.parameters) {
        const pNames: string[] = [];
        collectBindingNamesTs(ts, param.name, pNames);
        for (const nm of pNames) scope.add(nm);
      }
      if (node.body) {
        collectHoistedVarsTs(ts, node.body, scope);
        if (ts.isBlock(node.body)) {
          collectDirectLexicalBindingsTs(ts, node.body.statements, scope);
        }
      }
      withScope(scope, () => {
        for (const param of node.parameters) {
          if (param.initializer) visit(param.initializer);
          // Default values inside binding patterns
          if (!ts.isIdentifier(param.name)) visit(param.name);
        }
        if (node.body) {
          if (ts.isBlock(node.body)) {
            for (const stmt of node.body.statements) visit(stmt);
          } else {
            visit(node.body);
          }
        }
      });
      return;
    }

    // Class expression self-name scope
    if (ts.isClassExpression(node) && node.name) {
      withScope(new Set([node.name.text]), () => ts.forEachChild(node, visit));
      return;
    }

    // Block scope
    if (ts.isBlock(node)) {
      const scope = new Set<string>();
      collectDirectLexicalBindingsTs(ts, node.statements, scope);
      withScope(scope, () => ts.forEachChild(node, visit));
      return;
    }

    // CaseBlock scope
    if (ts.isCaseBlock(node)) {
      const scope = new Set<string>();
      for (const clause of node.clauses) {
        collectDirectLexicalBindingsTs(ts, clause.statements, scope);
      }
      withScope(scope, () => ts.forEachChild(node, visit));
      return;
    }

    // For / ForIn / ForOf scopes
    if (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) {
      const scope = new Set<string>();
      const init = node.initializer;
      if (init && ts.isVariableDeclarationList(init)) {
        const names: string[] = [];
        for (const d of init.declarations) collectBindingNamesTs(ts, d.name, names);
        for (const nm of names) scope.add(nm);
      }
      withScope(scope, () => ts.forEachChild(node, visit));
      return;
    }

    // Catch clause scope
    if (ts.isCatchClause(node)) {
      const scope = new Set<string>();
      if (node.variableDeclaration) {
        const names: string[] = [];
        collectBindingNamesTs(ts, node.variableDeclaration.name, names);
        for (const nm of names) scope.add(nm);
      }
      withScope(scope, () => ts.forEachChild(node, visit));
      return;
    }

    // Identifier reference check
    if (ts.isIdentifier(node)) {
      if (isIdentifierReferenceTs(ts, node) && !isBound(node.text)) {
        free.add(node.text);
      }
      return;
    }

    ts.forEachChild(node, visit);
  };

  visit(root);
  return [...free];
}

/**
 * Fallback analyzer when `typescript` is not installed.
 * Keeps code unchanged (0 risk of corrupting syntax) and provides conservative free-identifier hints.
 */
function fallbackPrecompile(code: string): PrecompileResult {
  const persistWorkspace = PERSIST_WORKSPACE_RE.test(code);
  return {
    code,
    declaredVars: [],
    localBindings: [],
    freeIdentifiers: [],
    exportedHelpers: [],
    persistWorkspace,
    staticImports: [],
    usedParser: "fallback",
  };
}

/**
 * Parse a codemode cell with TypeScript's AST (`<1ms`) to:
 * 1. Extract top-level `const`/`let`/`var` bindings (with full destructuring) and splice 0-newline `__nb` capture.
 * 2. Extract top-level `export [async] function f(...)` / `export const f = (...) => ...` helpers and erase `export` with 0 line shift.
 * 3. Compute accurate lexical free identifiers for carry-forward & helper auto-import.
 */
export function precompileCodemodeCell(
  code: string,
  options: { enableNotebookCapture?: boolean; enableExportHelpers?: boolean } = {},
): PrecompileResult {
  const src = String(code ?? "");
  const persistWorkspace = PERSIST_WORKSPACE_RE.test(src);
  if (!src.trim()) {
    return {
      code: src,
      declaredVars: [],
      localBindings: [],
      freeIdentifiers: [],
      exportedHelpers: [],
      persistWorkspace,
      staticImports: [],
      usedParser: loadTypeScript() ? "typescript" : "fallback",
    };
  }

  const ts = loadTypeScript();
  if (!ts) {
    return fallbackPrecompile(src);
  }

  const enableNotebookCapture = options.enableNotebookCapture !== false;
  const enableExportHelpers = options.enableExportHelpers !== false;

  const sf = ts.createSourceFile("cell.ts", src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

  // If the file has severe unrecoverable parse diagnostics that make AST splicing risky,
  // still compute freeIdentifiers safely, but avoid splicing broken statements.
  const parseDiagnostics = (sf as any).parseDiagnostics as Array<{ category?: number }> | undefined;
  const hasParseErrors = Array.isArray(parseDiagnostics) && parseDiagnostics.length > 0;

  // 1. Collect top-level static imports (used for helper dependency capture & deduplication)
  const staticImports: StaticImportInfo[] = [];
  const importByBinding = new Map<string, StaticImportInfo>();
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && !stmt.importClause?.isTypeOnly && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const start = stmt.getStart(sf);
      const end = stmt.getEnd();
      const text = src.slice(start, end);
      const specifier = stmt.moduleSpecifier.text;
      const bindings = collectImportBindingsTs(ts, stmt);
      const info: StaticImportInfo = {
        text,
        specifier,
        bindings,
        isNodeBuiltin: specifier.startsWith("node:"),
        start,
        end,
      };
      staticImports.push(info);
      for (const b of bindings) importByBinding.set(b, info);
    }
  }

  // 2. Collect top-level local bindings and free identifiers across the full SourceFile
  const localBindingsSet = new Set<string>();
  collectHoistedVarsTs(ts, sf, localBindingsSet);
  collectDirectLexicalBindingsTs(ts, sf.statements, localBindingsSet);
  const localBindings = [...localBindingsSet];
  const freeIdentifiers = collectFreeIdentifiersTs(ts, sf);

  const declaredVars: string[] = [];
  const declaredVarSet = new Set<string>();
  const exportedHelpers: ExportedHelperDef[] = [];
  const edits: TextEdit[] = [];

  const helperScope: "session" | "workspace" = persistWorkspace ? "workspace" : "session";

  const collectHelperImports = (fnNode: TS.Node, fnSource: string, helperName: string): {
    imports: string[];
    importBindings: string[];
    freeIdentifiers: string[];
    needsNode: boolean;
  } => {
    const fnFree = collectFreeIdentifiersTs(ts, fnNode);
    const seenImportTexts = new Set<string>();
    const imports: string[] = [];
    const importBindings: string[] = [];
    let needsNode = NODE_BUILTIN_REF_RE.test(fnSource);
    for (const ident of fnFree) {
      const imp = importByBinding.get(ident);
      if (imp) {
        if (!seenImportTexts.has(imp.text)) {
          seenImportTexts.add(imp.text);
          imports.push(imp.text);
          for (const b of imp.bindings) {
            if (!importBindings.includes(b)) importBindings.push(b);
          }
        }
        if (imp.isNodeBuiltin) needsNode = true;
      }
    }
    const importBindingSet = new Set(importBindings);
    const helperFree = fnFree.filter((ident) => (
      Boolean(ident)
      && ident !== helperName
      && !ident.startsWith("__jeito")
      && !ident.startsWith("__nb")
      && !NOTEBOOK_GLOBAL_DENYLIST.has(ident)
      && !importBindingSet.has(ident)
    ));
    return { imports, importBindings, freeIdentifiers: helperFree, needsNode };
  };

  if (!hasParseErrors) {
    for (const stmt of sf.statements) {
      // Skip `declare ...` ambient statements
      if (hasModifierTs(ts, stmt, ts.SyntaxKind.DeclareKeyword)) continue;

      const exportMod = hasModifierTs(ts, stmt, ts.SyntaxKind.ExportKeyword);
      const defaultMod = hasModifierTs(ts, stmt, ts.SyntaxKind.DefaultKeyword);

      // 2a. Exported function declarations: `export [async] function f(...) { ... }`
      if (enableExportHelpers && exportMod && !defaultMod && ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
        const name = stmt.name.text;
        if (isCollidingHelperName(name)) {
          throw new Error(`Cannot export helper '${name}': collides with built-in codemode global/verb.`);
        }
        const expStart = exportMod.getStart(sf);
        const expEnd = exportMod.getEnd();
        edits.push({ start: expStart, end: expEnd, replacement: " ".repeat(expEnd - expStart) });

        // Source without leading `export` keyword (preserving `async function f(...) { ... }`)
        const rawStmt = src.slice(expEnd, stmt.getEnd()).trimStart();
        const depInfo = collectHelperImports(stmt, rawStmt, name);
        exportedHelpers.push({
          name,
          source: rawStmt,
          imports: depInfo.imports,
          importBindings: depInfo.importBindings,
          freeIdentifiers: depInfo.freeIdentifiers,
          needsNode: depInfo.needsNode,
          scope: helperScope,
        });
        continue;
      }

      // 2b. Top-level variable statements: `const`/`let`/`var` (and `export const f = (...) => ...`)
      if (ts.isVariableStatement(stmt)) {
        // Check if this is `export const f = (...) => ...` or `export const f = [async] function(...) { ... }`
        if (enableExportHelpers && exportMod && !defaultMod) {
          const decls = stmt.declarationList.declarations;
          const allFnHelpers = decls.length > 0 && decls.every((d) => {
            if (!ts.isIdentifier(d.name) || !d.initializer) return false;
            const inner = unwrapExprForFuncCheck(ts, d.initializer);
            return ts.isArrowFunction(inner) || ts.isFunctionExpression(inner);
          });
          if (allFnHelpers) {
            const expStart = exportMod.getStart(sf);
            const expEnd = exportMod.getEnd();
            edits.push({ start: expStart, end: expEnd, replacement: " ".repeat(expEnd - expStart) });
            for (const d of decls) {
              const name = (d.name as TS.Identifier).text;
              if (isCollidingHelperName(name)) {
                throw new Error(`Cannot export helper '${name}': collides with built-in codemode global/verb.`);
              }
              const init = d.initializer!;
              const initSrc = src.slice(init.getStart(sf), init.getEnd()).trim();
              const depInfo = collectHelperImports(init, initSrc, name);
              exportedHelpers.push({
                name,
                source: initSrc,
                imports: depInfo.imports,
                importBindings: depInfo.importBindings,
                freeIdentifiers: depInfo.freeIdentifiers,
                needsNode: depInfo.needsNode,
                scope: helperScope,
              });
            }
            continue;
          }
        }

        // Top-level variable binding capture into __nb (skip `export` statements that aren't stripped in Node)
        if (enableNotebookCapture && !exportMod) {
          const names: string[] = [];
          for (const d of stmt.declarationList.declarations) {
            collectBindingNamesTs(ts, d.name, names);
          }
          const capturable: string[] = [];
          for (const nm of names) {
            if (!isDenylistedNotebookName(nm)) {
              capturable.push(nm);
              if (!declaredVarSet.has(nm)) {
                declaredVarSet.add(nm);
                declaredVars.push(nm);
              }
            }
          }
          if (capturable.length > 0) {
            const end = stmt.getEnd();
            const needsSemi = end > 0 && src[end - 1] !== ";";
            const assignments = capturable
              .map((nm) => `__nb[${JSON.stringify(nm)}]=typeof ${nm}!=="undefined"?${nm}:undefined;`)
              .join("");
            edits.push({
              start: end,
              end,
              replacement: `${needsSemi ? ";" : ""}${assignments}`,
            });
          }
        }
      }
    }
  }

  const transformed = applyTextEdits(src, edits);
  return {
    code: transformed,
    declaredVars,
    localBindings,
    freeIdentifiers,
    exportedHelpers,
    persistWorkspace,
    staticImports,
    usedParser: "typescript",
  };
}

/** Collect free identifiers from a standalone helper function expression or declaration source. */
export function collectFreeIdentifiersFromSource(source: string): string[] {
  const ts = loadTypeScript();
  if (!ts) return [];
  const sf = ts.createSourceFile("helper.ts", `const __h = (\n${source}\n);`, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  return collectFreeIdentifiersTs(ts, sf).filter((id) => id !== "__h");
}

/** Collect non-global, non-import, non-self free identifiers for a helper function source. */
export function collectHelperFreeIdentifiers(
  source: string,
  helperName?: string,
  importBindings?: ReadonlyArray<string>,
): string[] {
  const raw = collectFreeIdentifiersFromSource(source);
  const impSet = importBindings && importBindings.length > 0 ? new Set(importBindings) : undefined;
  return raw.filter((ident) => (
    Boolean(ident)
    && ident !== helperName
    && !ident.startsWith("__jeito")
    && !ident.startsWith("__nb")
    && !NOTEBOOK_GLOBAL_DENYLIST.has(ident)
    && !impSet?.has(ident)
  ));
}

/** Return true iff `source` parses as a single standalone FunctionDeclaration whose name matches `name`. */
export function isDirectNamedFunctionDeclaration(source: string, name: string): boolean {
  const trimmed = String(source ?? "").trim().replace(/;+$/, "").trim();
  if (!trimmed || !name) return false;
  const ts = loadTypeScript();
  if (!ts) return false;
  const sf = ts.createSourceFile("helper.js", trimmed, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  const diags = (sf as any).parseDiagnostics as Array<unknown> | undefined;
  if (Array.isArray(diags) && diags.length > 0) return false;
  if (sf.statements.length !== 1) return false;
  const stmt = sf.statements[0]!;
  return ts.isFunctionDeclaration(stmt) && stmt.name?.text === name && Boolean(stmt.body);
}

export interface NodeTopLevelSyntaxInfo {
  shebangEnd: number;
  hasParseError: boolean;
  parseErrorLine?: number;
  hasTopLevelReturn: boolean;
  hasUnstrippableExport: boolean;
  strippableExportSpans: Array<{ start: number; end: number }>;
  staticImports: Array<{ start: number; end: number }>;
  firstNonImportTokenStart: number;
}

/**
 * Single TypeScript AST analysis for `prepareNodeSource`: identifies top-level static imports,
 * top-level `return` statements (outside any function/method/static-block body), strippable `export`
 * modifiers, and parse diagnostics (so syntax errors skip import hoisting and keep 1:1 line numbers).
 */
export function analyzeNodeTopLevelSyntax(source: string): NodeTopLevelSyntaxInfo {
  const src = String(source ?? "");
  let shebangEnd = 0;
  if (src.startsWith("#!")) {
    const nl = src.indexOf("\n");
    shebangEnd = nl >= 0 ? nl + 1 : src.length;
  }
  const ts = loadTypeScript();
  if (!ts) {
    return {
      shebangEnd,
      hasParseError: false,
      hasTopLevelReturn: false,
      hasUnstrippableExport: false,
      strippableExportSpans: [],
      staticImports: [],
      firstNonImportTokenStart: -1,
    };
  }
  const sf = ts.createSourceFile("cell.ts", src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const parseDiags = ((sf as any).parseDiagnostics as ReadonlyArray<TS.DiagnosticWithLocation> | undefined) ?? [];
  const hasParseError = parseDiags.length > 0;
  let parseErrorLine: number | undefined;
  if (hasParseError) {
    const firstDiag = parseDiags[0];
    if (firstDiag && typeof firstDiag.start === "number") {
      parseErrorLine = sf.getLineAndCharacterOfPosition(firstDiag.start).line + 1;
    }
  }

  const staticImports: Array<{ start: number; end: number }> = [];
  const strippableExportSpans: Array<{ start: number; end: number }> = [];
  let firstNonImportTokenStart = -1;
  let hasTopLevelReturn = false;
  let hasUnstrippableExport = false;

  const visitForTopLevelReturn = (node: TS.Node): void => {
    if (hasTopLevelReturn) return;
    if (isFunctionLikeScopeTs(ts, node) || ts.isClassStaticBlockDeclaration(node)) return;
    if (ts.isReturnStatement(node)) {
      hasTopLevelReturn = true;
      return;
    }
    ts.forEachChild(node, visitForTopLevelReturn);
  };

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt)) {
      staticImports.push({ start: stmt.getStart(sf), end: stmt.getEnd() });
      continue;
    }
    if (!ts.isEmptyStatement(stmt) && firstNonImportTokenStart < 0) {
      firstNonImportTokenStart = stmt.getStart(sf);
    }
    if (ts.isExportDeclaration(stmt) || ts.isExportAssignment(stmt)) {
      hasUnstrippableExport = true;
    } else {
      const expMod = hasModifierTs(ts, stmt, ts.SyntaxKind.ExportKeyword);
      if (expMod) {
        const defMod = hasModifierTs(ts, stmt, ts.SyntaxKind.DefaultKeyword);
        const isStrippableDecl = !defMod && (
          ts.isVariableStatement(stmt)
          || ts.isFunctionDeclaration(stmt)
          || ts.isClassDeclaration(stmt)
          || ts.isInterfaceDeclaration(stmt)
          || ts.isTypeAliasDeclaration(stmt)
          || ts.isEnumDeclaration(stmt)
        );
        if (isStrippableDecl) {
          strippableExportSpans.push({ start: expMod.getStart(sf), end: expMod.getEnd() });
        } else {
          hasUnstrippableExport = true;
        }
      }
    }
    visitForTopLevelReturn(stmt);
  }

  return {
    shebangEnd,
    hasParseError,
    ...(parseErrorLine !== undefined ? { parseErrorLine } : {}),
    hasTopLevelReturn,
    hasUnstrippableExport,
    strippableExportSpans,
    staticImports,
    firstNonImportTokenStart,
  };
}
