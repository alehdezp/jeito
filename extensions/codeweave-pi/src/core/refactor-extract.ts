// 1-Call Behavior-Locked Module Extraction (`refactor.extract`).
// Supports first-class AST extraction for TypeScript/JS (via TS compiler AST) and Python (via `python3 -c ast`),
// plus clean block extraction for Rust/Go.
// Atomically validates syntax, LSP diagnostics, and optional `verify` command — rolling back BOTH files on any failure.

import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

import { isInsideRoot } from "./doc-code-index.ts";
import { clearEdgesFooterShown, invalidateEdgesCache } from "./edges-footer.ts";
import { validateLspPaths } from "./lsp-validation.ts";
import { invalidateCorpusCache } from "./navigation-corpus-policy.ts";
import { canonicalExistingPath, expandTilde } from "./path-resolve.ts";
import { syncGraphPathsInBackground } from "./pi-nav-native.ts";
import { detectProjectRoot } from "./project-root.ts";
import { isSecretWorkspacePath } from "./redaction.ts";
import { computeTag, snapshots } from "./snapshot-store.ts";
import { validateLandedSyntax } from "./syntax-validation.ts";
import { normalizeToLF, stripBom } from "./text-normalize.ts";

const execFileP = promisify(execFile);

export interface RefactorExtractParams {
  cwd?: string;
  /** Selector: `"path::[fn1,fn2]"`, `"path::fn1"`, `"path:start..end"`, or bare `"path"` with `symbols: [...]`. */
  from: string;
  /** Destination file path (relative to `cwd` or absolute). */
  to: string;
  /** Re-export extracted symbols from `from` so external callers keep working (default: true). */
  reexport?: boolean;
  /** Optional verification command (e.g. `"pytest -q"` or `"node --test"`). Rolls back atomically on failure. */
  verify?: string;
  /** Optional explicit symbol names when `from` is a bare path. */
  symbols?: string[];
  /** Skip LSP validation (default: false). */
  skipLsp?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface RefactorExtractResult {
  ok: boolean;
  status: "success" | "error";
  rolledBack?: boolean;
  from: {
    path: string;
    beforeHash?: string;
    hash?: string;
    removedSymbols: string[];
  };
  to: {
    path: string;
    hash?: string;
    extractedSymbols: string[];
  };
  reexported: boolean;
  sharedHelpers?: string[];
  warnings: string[];
  lsp?: {
    clean: boolean;
    checked: number;
    errors: number;
    diagnostics?: Array<{ path: string; line: number; message: string }>;
  };
  verify?: {
    ok: boolean;
    exitCode: number;
    output: string;
    command: string;
  };
  text: string;
  error?: string;
}

interface ParsedFromSelector {
  filePath: string;
  symbols?: string[];
  range?: { start: number; end: number };
}

interface ExtractPlan {
  newFromText: string;
  newToText: string;
  extractedSymbols: string[];
  sharedHelpers: string[];
  warnings: string[];
}

export function parseExtractFromSelector(rawFrom: string, explicitSymbols?: string[]): ParsedFromSelector {
  const trimmed = String(rawFrom ?? "").trim();
  if (!trimmed) throw new Error("refactor.extract requires a non-empty `from` selector.");

  // Form 1: path::[fn1, fn2]
  const listM = /^(.+?)::\[([^\]]+)\]$/.exec(trimmed);
  if (listM?.[1] && listM[2]) {
    const syms = listM[2].split(",").map(s => s.trim()).filter(Boolean);
    if (syms.length === 0) throw new Error(`No symbols specified in selector: ${trimmed}`);
    return { filePath: listM[1].trim(), symbols: syms };
  }

  // Form 2: path::fn1 or path::fn1,fn2
  const symM = /^(.+?)::([A-Za-z_$][A-Za-z0-9_$,\s]*)$/.exec(trimmed);
  if (symM?.[1] && symM[2]) {
    const syms = symM[2].split(",").map(s => s.trim()).filter(Boolean);
    return { filePath: symM[1].trim(), symbols: syms };
  }

  // Form 3: path:start..end or path:start-end
  const rangeM = /^(.+?):(\d+)(?:\.\.|-)(\d+)$/.exec(trimmed);
  if (rangeM?.[1] && rangeM[2] && rangeM[3]) {
    const start = Number(rangeM[2]);
    const end = Number(rangeM[3]);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) {
      throw new Error(`Invalid line range in selector: ${trimmed}`);
    }
    return { filePath: rangeM[1].trim(), range: { start, end } };
  }

  if (Array.isArray(explicitSymbols) && explicitSymbols.length > 0) {
    return { filePath: trimmed, symbols: explicitSymbols.map(s => String(s).trim()).filter(Boolean) };
  }

  throw new Error(
    `Invalid \`from\` selector ${JSON.stringify(trimmed)}. Use "path::[fn1,fn2]", "path::fn1", or "path:start..end".`,
  );
}

function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}

function computeRelativeJsImportSpecifier(fromFile: string, toFile: string, preferExtension: "ts" | "js" | "none"): string {
  let rel = toPosix(relative(dirname(fromFile), toFile));
  if (!rel.startsWith(".")) rel = `./${rel}`;
  const ext = extname(rel);
  if (preferExtension === "none") {
    return ext ? rel.slice(0, -ext.length) : rel;
  }
  if (preferExtension === "js") {
    if (ext === ".ts" || ext === ".tsx") return `${rel.slice(0, -ext.length)}.js`;
    if (ext === ".mts") return `${rel.slice(0, -ext.length)}.mjs`;
    if (ext === ".cts") return `${rel.slice(0, -ext.length)}.cjs`;
    return rel;
  }
  return rel;
}

function detectImportExtensionStyle(sourceText: string, fromAbs: string): "ts" | "js" | "none" {
  const matches = [...sourceText.matchAll(/from\s+["'](\.[^"']+)["']/g)].map(m => m[1]!);
  if (matches.some(s => /\.(?:ts|tsx|mts|cts)$/.test(s))) return "ts";
  if (matches.some(s => /\.(?:js|jsx|mjs|cjs)$/.test(s))) return "js";
  if (matches.length > 0) return "none";
  const ext = extname(fromAbs).toLowerCase();
  if (ext === ".mts" || ext === ".mjs" || ext === ".cjs") return "ts";
  // Check nearest tsconfig.json for allowImportingTsExtensions
  let dir = dirname(fromAbs);
  for (let hop = 0; hop < 6; hop++) {
    const tsCfg = join(dir, "tsconfig.json");
    if (existsSync(tsCfg)) {
      try {
        const raw = readFileSync(tsCfg, "utf8");
        if (/"allowImportingTsExtensions"\s*:\s*true/.test(raw)) return "ts";
      } catch {}
      break;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return "none";
}

function rebaseRelativeSpecifier(specifier: string, oldFile: string, newFile: string): string {
  if (!specifier.startsWith(".")) return specifier;
  const oldDir = dirname(oldFile);
  const newDir = dirname(newFile);
  if (oldDir === newDir) return specifier;
  const targetAbs = resolve(oldDir, specifier);
  let rel = toPosix(relative(newDir, targetAbs));
  if (!rel.startsWith(".")) rel = `./${rel}`;
  return rel;
}

/** First-class TypeScript / JavaScript / TSX AST extraction using `typescript` compiler API. */
async function planTypeScriptExtraction(params: {
  fromAbs: string;
  toAbs: string;
  sourceText: string;
  existingToText?: string;
  selector: ParsedFromSelector;
  reexport: boolean;
}): Promise<ExtractPlan> {
  const tsMod: any = await import("typescript");
  const ts = tsMod.default ?? tsMod;

  const { fromAbs, toAbs, sourceText, existingToText, selector, reexport } = params;
  const ext = extname(fromAbs).toLowerCase();
  const scriptKind = ext === ".tsx"
    ? ts.ScriptKind.TSX
    : ext === ".jsx"
      ? ts.ScriptKind.JSX
      : ext === ".js" || ext === ".mjs" || ext === ".cjs"
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS;

  const sf = ts.createSourceFile(fromAbs, sourceText, ts.ScriptTarget.Latest, true, scriptKind);

  interface StmtInfo {
    index: number;
    node: any;
    startPos: number; // includes leading comments attached directly to node
    endPos: number;
    startLine: number; // 1-based
    endLine: number; // 1-based
    rawText: string;
    isImport: boolean;
    isExported: boolean;
    isTypeOnly: boolean;
    declaredNames: string[];
    referencedIdents: Set<string>;
  }

  const collectReferencedIdentifiers = (node: any): Set<string> => {
    const idents = new Set<string>();
    const visit = (n: any) => {
      if (!n) return;
      if (ts.isIdentifier(n)) {
        const parent = n.parent;
        // Skip property access RHS (`obj.foo`), property assignment name (`{ foo: 1 }`), and labeled statements
        if (parent && ts.isPropertyAccessExpression(parent) && parent.name === n) return;
        if (parent && ts.isPropertyAssignment(parent) && parent.name === n) return;
        if (parent && ts.isMethodDeclaration(parent) && parent.name === n) return;
        idents.add(n.text);
      }
      ts.forEachChild(n, visit);
    };
    visit(node);
    return idents;
  };

  const hasExportModifier = (node: any): boolean => {
    const mods = ts.canHaveModifiers?.(node) ? ts.getModifiers(node) : node.modifiers;
    return Array.isArray(mods) && mods.some((m: any) => m.kind === ts.SyntaxKind.ExportKeyword);
  };

  const getDeclaredNames = (node: any): { names: string[]; typeOnly: boolean } => {
    if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isEnumDeclaration(node)) {
      return { names: node.name ? [node.name.text] : [], typeOnly: false };
    }
    if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) {
      return { names: node.name ? [node.name.text] : [], typeOnly: true };
    }
    if (ts.isVariableStatement(node)) {
      const names: string[] = [];
      for (const decl of node.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) names.push(decl.name.text);
        else if (ts.isObjectBindingPattern(decl.name) || ts.isArrayBindingPattern(decl.name)) {
          for (const el of decl.name.elements) {
            if (ts.isBindingElement(el) && ts.isIdentifier(el.name)) names.push(el.name.text);
          }
        }
      }
      return { names, typeOnly: false };
    }
    return { names: [], typeOnly: false };
  };

  const stmts: StmtInfo[] = sf.statements.map((node: any, index: number) => {
    const fullStart = node.getFullStart();
    const tokenStart = node.getStart(sf);
    const leadingComments = ts.getLeadingCommentRanges(sourceText, fullStart) ?? [];
    // Attach trailing contiguous comments directly preceding tokenStart (skip file-header comments separated by blank line)
    let startPos = tokenStart;
    for (let c = leadingComments.length - 1; c >= 0; c--) {
      const range = leadingComments[c]!;
      const between = sourceText.slice(range.end, startPos);
      const blankLines = (between.match(/\n/g) ?? []).length;
      if (blankLines <= 1) {
        startPos = range.pos;
      } else {
        break;
      }
    }
    const endPos = node.getEnd();
    const startLine = sf.getLineAndCharacterOfPosition(tokenStart).line + 1;
    const endLine = sf.getLineAndCharacterOfPosition(endPos).line + 1;
    const { names, typeOnly } = getDeclaredNames(node);
    const referencedIdents = ts.isImportDeclaration(node) ? new Set<string>() : collectReferencedIdentifiers(node);
    for (const dn of names) referencedIdents.delete(dn);
    return {
      index,
      node,
      startPos,
      endPos,
      startLine,
      endLine,
      rawText: sourceText.slice(startPos, endPos),
      isImport: ts.isImportDeclaration(node),
      isExported: hasExportModifier(node),
      isTypeOnly: typeOnly,
      declaredNames: names,
      referencedIdents,
    };
  });

  // Select target statements by symbol names or line range
  const selectedIndices = new Set<number>();
  if (selector.symbols && selector.symbols.length > 0) {
    const wanted = new Set(selector.symbols);
    const found = new Set<string>();
    for (const s of stmts) {
      if (s.isImport) continue;
      if (s.declaredNames.some(n => wanted.has(n))) {
        selectedIndices.add(s.index);
        for (const n of s.declaredNames) if (wanted.has(n)) found.add(n);
      }
    }
    const missing = selector.symbols.filter(n => !found.has(n));
    if (missing.length > 0) {
      const available = stmts.flatMap(s => s.declaredNames).filter(Boolean);
      throw new Error(
        `Symbol(s) not found at top level of ${basename(fromAbs)}: ${missing.join(", ")}. Available top-level declarations: ${available.slice(0, 20).join(", ") || "(none)"}.`,
      );
    }
  } else if (selector.range) {
    const { start, end } = selector.range;
    for (const s of stmts) {
      if (s.isImport) continue;
      if (s.endLine >= start && s.startLine <= end) {
        selectedIndices.add(s.index);
      }
    }
    if (selectedIndices.size === 0) {
      throw new Error(`No top-level declarations overlap ${basename(fromAbs)}:${start}..${end}.`);
    }
  }

  const selectedStmts = stmts.filter(s => selectedIndices.has(s.index));
  const remainingStmts = stmts.filter(s => !selectedIndices.has(s.index) && !s.isImport);
  const importStmts = stmts.filter(s => s.isImport);

  const extractedNames = new Set<string>();
  const extractedTypeNames = new Set<string>();
  const extractedValueNames = new Set<string>();
  const extractedRefs = new Set<string>();
  for (const s of selectedStmts) {
    for (const n of s.declaredNames) {
      extractedNames.add(n);
      if (s.isTypeOnly) extractedTypeNames.add(n);
      else extractedValueNames.add(n);
    }
    for (const ref of s.referencedIdents) extractedRefs.add(ref);
  }
  for (const n of extractedNames) extractedRefs.delete(n);

  const remainingDeclaredNames = new Set<string>();
  const remainingDeclaredTypeNames = new Set<string>();
  const remainingRefs = new Set<string>();
  for (const s of remainingStmts) {
    for (const n of s.declaredNames) {
      remainingDeclaredNames.add(n);
      if (s.isTypeOnly) remainingDeclaredTypeNames.add(n);
    }
    for (const ref of s.referencedIdents) remainingRefs.add(ref);
  }

  // (a) Partition header imports: which ones are needed by `to`, which ones stay in `from`
  const toImportLines: string[] = [];
  const keptFromImportIndices = new Set<number>();

  interface ParsedImportSpec {
    localName: string;
    rendered: string;
    isTypeOnly: boolean;
  }

  for (const imp of importStmts) {
    const clause = imp.node.importClause;
    const modSpec = ts.isStringLiteral(imp.node.moduleSpecifier) ? imp.node.moduleSpecifier.text : "";
    if (!clause) {
      // Side-effect import (`import "./polyfill"`) — keep in `from`
      keptFromImportIndices.add(imp.index);
      continue;
    }
    const isWholeTypeOnly = Boolean(clause.isTypeOnly);
    const defaultName = clause.name?.text as string | undefined;
    let nsName: string | undefined;
    const namedSpecs: ParsedImportSpec[] = [];
    if (clause.namedBindings) {
      if (ts.isNamespaceImport(clause.namedBindings)) {
        nsName = clause.namedBindings.name.text;
      } else if (ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          const localName = el.name.text;
          const propName = el.propertyName?.text;
          const isType = Boolean(el.isTypeOnly);
          const rendered = `${isType ? "type " : ""}${propName ? `${propName} as ${localName}` : localName}`;
          namedSpecs.push({ localName, rendered, isTypeOnly: isType || isWholeTypeOnly });
        }
      }
    }

    const buildFilteredImport = (needed: Set<string>, specifier: string): string | undefined => {
      const wantDef = defaultName && needed.has(defaultName) ? defaultName : undefined;
      const wantNs = nsName && needed.has(nsName) ? nsName : undefined;
      const wantNamed = namedSpecs.filter(sp => needed.has(sp.localName));
      if (!wantDef && !wantNs && wantNamed.length === 0) return undefined;
      const parts: string[] = [];
      if (wantDef) parts.push(wantDef);
      if (wantNs) parts.push(`* as ${wantNs}`);
      if (wantNamed.length > 0) parts.push(`{ ${wantNamed.map(sp => sp.rendered).join(", ")} }`);
      const typeKw = isWholeTypeOnly ? "type " : "";
      return `import ${typeKw}${parts.join(", ")} from ${JSON.stringify(specifier)};`;
    };

    const rebasedForTo = rebaseRelativeSpecifier(modSpec, fromAbs, toAbs);
    const forTo = buildFilteredImport(extractedRefs, rebasedForTo);
    if (forTo) toImportLines.push(forTo);

    const forFrom = buildFilteredImport(remainingRefs, modSpec);
    if (forFrom) keptFromImportIndices.add(imp.index);
  }

  // (b) Shared un-extracted helpers/constants inside `from` referenced by extracted symbols
  const sharedHelpers = [...remainingDeclaredNames].filter(name => extractedRefs.has(name)).sort();
  const warnings: string[] = [];
  const extStyle = detectImportExtensionStyle(sourceText, fromAbs);
  const relToFromFrom = computeRelativeJsImportSpecifier(fromAbs, toAbs, extStyle);
  const relFromFromTo = computeRelativeJsImportSpecifier(toAbs, fromAbs, extStyle);

  const fromNeedsValues = [...extractedValueNames].filter(n => remainingRefs.has(n));
  const fromNeedsTypes = [...extractedTypeNames].filter(n => remainingRefs.has(n));

  if (sharedHelpers.length > 0) {
    const sharedVal = sharedHelpers.filter(n => !remainingDeclaredTypeNames.has(n));
    const sharedTypes = sharedHelpers.filter(n => remainingDeclaredTypeNames.has(n));
    if (sharedVal.length > 0) {
      toImportLines.push(`import { ${sharedVal.join(", ")} } from ${JSON.stringify(relFromFromTo)};`);
    }
    if (sharedTypes.length > 0) {
      toImportLines.push(`import type { ${sharedTypes.join(", ")} } from ${JSON.stringify(relFromFromTo)};`);
    }
    if (fromNeedsValues.length > 0 || reexport) {
      warnings.push(
        `Circular dependency introduced: ${basename(toAbs)} imports shared helper(s) [${sharedHelpers.join(", ")}] from ${basename(fromAbs)}, while ${basename(fromAbs)} imports/re-exports from ${basename(toAbs)}. Consider extracting [${sharedHelpers.join(", ")}] as well.`,
      );
    }
  }

  // Ensure every extracted declaration in `to` is exported
  const ensureExportedTs = (raw: string, alreadyExported: boolean): string => {
    if (alreadyExported) return raw;
    return raw.replace(
      /^((?:[\s\S]*?\n)??)([ \t]*)(async\s+function\b|function\b|class\b|interface\b|type\b|enum\b|const\b|let\b|var\b)/,
      "$1$2export $3",
    );
  };

  // Assemble `to` file
  const extractedBodies = selectedStmts.map(s => ensureExportedTs(s.rawText, s.isExported).trim());
  const toChunks: string[] = [];
  if (existingToText && existingToText.trim().length > 0) {
    toChunks.push(existingToText.trimEnd());
    if (toImportLines.length > 0) toChunks.push(toImportLines.join("\n"));
    toChunks.push(extractedBodies.join("\n\n"));
  } else {
    if (toImportLines.length > 0) toChunks.push(toImportLines.join("\n"));
    toChunks.push(extractedBodies.join("\n\n"));
  }
  const newToText = `${toChunks.filter(Boolean).join("\n\n")}\n`;

  // Assemble updated `from` file:
  // 1) Mark any non-exported shared helpers in `from` as `export` so `to` can import them.
  // 2) Remove extracted statements and unused header imports.
  // 3) Insert import from `relToFromFrom` if remaining code uses extracted symbols, plus re-export if `reexport`.
  const sharedSet = new Set(sharedHelpers);
  const edits: Array<{ start: number; end: number; replacement: string }> = [];

  for (const s of stmts) {
    if (selectedIndices.has(s.index)) {
      edits.push({ start: s.startPos, end: s.endPos, replacement: "" });
    } else if (s.isImport && !keptFromImportIndices.has(s.index)) {
      edits.push({ start: s.startPos, end: s.endPos, replacement: "" });
    } else if (!s.isImport && !s.isExported && s.declaredNames.some(n => sharedSet.has(n))) {
      edits.push({ start: s.startPos, end: s.endPos, replacement: ensureExportedTs(s.rawText, false) });
    }
  }

  let patchedFrom = sourceText;
  for (const ed of edits.sort((a, b) => b.start - a.start)) {
    patchedFrom = patchedFrom.slice(0, ed.start) + ed.replacement + patchedFrom.slice(ed.end);
  }
  // Collapse excessive blank lines left by removed declarations
  patchedFrom = patchedFrom.replace(/\n{3,}/g, "\n\n").trim();

  const bridgeImportLines: string[] = [];
  if (fromNeedsValues.length > 0) {
    bridgeImportLines.push(`import { ${fromNeedsValues.join(", ")} } from ${JSON.stringify(relToFromFrom)};`);
  }
  if (fromNeedsTypes.length > 0) {
    bridgeImportLines.push(`import type { ${fromNeedsTypes.join(", ")} } from ${JSON.stringify(relToFromFrom)};`);
  }

  const reexportLines: string[] = [];
  if (reexport) {
    const valList = [...extractedValueNames];
    const typeList = [...extractedTypeNames];
    if (valList.length > 0) {
      reexportLines.push(`export { ${valList.join(", ")} } from ${JSON.stringify(relToFromFrom)};`);
    }
    if (typeList.length > 0) {
      reexportLines.push(`export type { ${typeList.join(", ")} } from ${JSON.stringify(relToFromFrom)};`);
    }
  }

  // Insert bridge imports after the last remaining import line (or at top of file)
  if (bridgeImportLines.length > 0) {
    const fromLines = patchedFrom.split("\n");
    let lastImportLineIdx = -1;
    for (let i = 0; i < fromLines.length; i++) {
      if (/^\s*import\b/.test(fromLines[i]!)) lastImportLineIdx = i;
    }
    if (lastImportLineIdx >= 0) {
      fromLines.splice(lastImportLineIdx + 1, 0, ...bridgeImportLines);
    } else {
      fromLines.unshift(...bridgeImportLines, "");
    }
    patchedFrom = fromLines.join("\n");
  }

  if (reexportLines.length > 0) {
    patchedFrom = patchedFrom ? `${patchedFrom}\n\n${reexportLines.join("\n")}` : reexportLines.join("\n");
  }
  const newFromText = `${patchedFrom.replace(/\n{3,}/g, "\n\n").trim()}\n`;

  return {
    newFromText,
    newToText,
    extractedSymbols: [...extractedNames],
    sharedHelpers,
    warnings,
  };
}

const PYTHON_AST_ANALYZER = String.raw`
import ast, json, sys

src = sys.stdin.read()
tree = ast.parse(src)
stmts = []

def collect_names(node):
    names = set()
    for sub in ast.walk(node):
        if isinstance(sub, ast.Name):
            names.add(sub.id)
    return sorted(names)

for idx, node in enumerate(tree.body):
    start = node.lineno
    if hasattr(node, "decorator_list") and node.decorator_list:
        start = min(start, min(d.lineno for d in node.decorator_list))
    end = getattr(node, "end_lineno", node.lineno)
    entry = {
        "index": idx,
        "type": type(node).__name__,
        "startLine": start,
        "endLine": end,
        "isImport": False,
        "isFuture": False,
        "declared": [],
        "imported": [],
        "refs": [],
    }
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
        entry["declared"] = [node.name]
        refs = set(collect_names(node))
        refs.discard(node.name)
        entry["refs"] = sorted(refs)
    elif isinstance(node, ast.Assign):
        decls = []
        for t in node.targets:
            if isinstance(t, ast.Name):
                decls.append(t.id)
            elif isinstance(t, (ast.Tuple, ast.List)):
                for el in t.elts:
                    if isinstance(el, ast.Name):
                        decls.append(el.id)
        entry["declared"] = decls
        refs = set(collect_names(node.value))
        entry["refs"] = sorted(refs)
    elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
        entry["declared"] = [node.target.id]
        refs = set(collect_names(node.annotation))
        if node.value is not None:
            refs.update(collect_names(node.value))
        entry["refs"] = sorted(refs)
    elif isinstance(node, ast.Import):
        entry["isImport"] = True
        entry["imported"] = [a.asname or a.name.split(".")[0] for a in node.names]
    elif isinstance(node, ast.ImportFrom):
        entry["isImport"] = True
        entry["isFuture"] = (node.module == "__future__")
        entry["imported"] = [a.asname or a.name for a in node.names]
    else:
        entry["refs"] = collect_names(node)
    stmts.append(entry)

print(json.dumps({"stmts": stmts}))
`;

/** First-class Python AST extraction via `python3` stdlib `ast` (stdin -> JSON, zero temp files). */
function planPythonExtraction(params: {
  fromAbs: string;
  toAbs: string;
  sourceText: string;
  existingToText?: string;
  selector: ParsedFromSelector;
  reexport: boolean;
}): ExtractPlan {
  const { fromAbs, toAbs, sourceText, existingToText, selector, reexport } = params;
  let parsedJson: string;
  try {
    parsedJson = execFileSync("python3", ["-c", PYTHON_AST_ANALYZER], {
      input: sourceText,
      encoding: "utf8",
      timeout: 8_000,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
    });
  } catch (err: any) {
    throw new Error(`Python AST analysis failed for ${basename(fromAbs)}: ${err?.stderr || err?.message || String(err)}`);
  }

  const parsed = JSON.parse(parsedJson) as {
    stmts: Array<{
      index: number;
      type: string;
      startLine: number;
      endLine: number;
      isImport: boolean;
      isFuture: boolean;
      declared: string[];
      imported: string[];
      refs: string[];
    }>;
  };

  const lines = sourceText.split("\n");
  const sliceLines = (startLine: number, endLine: number) => lines.slice(startLine - 1, endLine).join("\n");

  const selectedIndices = new Set<number>();
  if (selector.symbols && selector.symbols.length > 0) {
    const wanted = new Set(selector.symbols);
    const found = new Set<string>();
    for (const s of parsed.stmts) {
      if (s.isImport) continue;
      if (s.declared.some(n => wanted.has(n))) {
        selectedIndices.add(s.index);
        for (const n of s.declared) if (wanted.has(n)) found.add(n);
      }
    }
    const missing = selector.symbols.filter(n => !found.has(n));
    if (missing.length > 0) {
      const avail = parsed.stmts.flatMap(s => s.declared).filter(Boolean);
      throw new Error(
        `Symbol(s) not found at top level of ${basename(fromAbs)}: ${missing.join(", ")}. Available top-level declarations: ${avail.slice(0, 20).join(", ") || "(none)"}.`,
      );
    }
  } else if (selector.range) {
    const { start, end } = selector.range;
    for (const s of parsed.stmts) {
      if (s.isImport) continue;
      if (s.endLine >= start && s.startLine <= end) selectedIndices.add(s.index);
    }
    if (selectedIndices.size === 0) {
      throw new Error(`No top-level Python statements overlap ${basename(fromAbs)}:${start}..${end}.`);
    }
  }

  const selectedStmts = parsed.stmts.filter(s => selectedIndices.has(s.index));
  const remainingStmts = parsed.stmts.filter(s => !selectedIndices.has(s.index) && !s.isImport);
  const importStmts = parsed.stmts.filter(s => s.isImport);

  const extractedNames = new Set<string>();
  const extractedRefs = new Set<string>();
  for (const s of selectedStmts) {
    for (const n of s.declared) extractedNames.add(n);
    for (const r of s.refs) extractedRefs.add(r);
  }
  for (const n of extractedNames) extractedRefs.delete(n);

  const remainingDeclared = new Set<string>();
  const remainingRefs = new Set<string>();
  for (const s of remainingStmts) {
    for (const n of s.declared) remainingDeclared.add(n);
    for (const r of s.refs) remainingRefs.add(r);
  }

  const toImportLines: string[] = [];
  const keptFromImports = new Set<number>();
  for (const imp of importStmts) {
    const raw = sliceLines(imp.startLine, imp.endLine);
    if (imp.isFuture) {
      toImportLines.push(raw);
      keptFromImports.add(imp.index);
      continue;
    }
    const neededByTo = imp.imported.some(name => name === "*" || extractedRefs.has(name));
    const neededByFrom = imp.imported.some(name => name === "*" || remainingRefs.has(name));
    if (neededByTo) toImportLines.push(raw);
    if (neededByFrom) keptFromImports.add(imp.index);
  }

  const fromDir = dirname(fromAbs);
  const toDir = dirname(toAbs);
  const isPackage = existsSync(join(fromDir, "__init__.py"));
  const toRelFromDir = toPosix(relative(fromDir, toAbs)).replace(/\.pyi?$/, "");
  const toModuleDotted = toRelFromDir.startsWith("..")
    ? basename(toAbs, extname(toAbs))
    : toRelFromDir.split("/").filter(Boolean).join(".");
  const fromModuleName = basename(fromAbs, extname(fromAbs));
  const toImportTarget = isPackage && !toRelFromDir.startsWith("..")
    ? `.${toModuleDotted}`
    : toModuleDotted;
  const fromImportTarget = isPackage && fromDir === toDir
    ? `.${fromModuleName}`
    : fromModuleName;

  const sharedHelpers = [...remainingDeclared].filter(n => extractedRefs.has(n)).sort();
  const warnings: string[] = [];
  const extractedList = [...extractedNames];
  const fromUsesExtracted = extractedList.some(n => remainingRefs.has(n));

  if (sharedHelpers.length > 0) {
    toImportLines.push(`from ${fromImportTarget} import ${sharedHelpers.join(", ")}`);
    if (fromUsesExtracted || reexport) {
      warnings.push(
        `Circular Python import introduced: ${basename(toAbs)} imports [${sharedHelpers.join(", ")}] from ${basename(fromAbs)}, while ${basename(fromAbs)} imports from ${basename(toAbs)}. Consider extracting [${sharedHelpers.join(", ")}] together.`,
      );
    }
  }

  const extractedBlocks = selectedStmts.map(s => sliceLines(s.startLine, s.endLine).trimEnd());
  const toParts: string[] = [];
  if (existingToText && existingToText.trim().length > 0) {
    toParts.push(existingToText.trimEnd());
  }
  if (toImportLines.length > 0) toParts.push(toImportLines.join("\n"));
  toParts.push(extractedBlocks.join("\n\n\n"));
  const newToText = `${toParts.filter(Boolean).join("\n\n")}\n`;

  // Rebuild `from` by removing extracted statements & unused imports
  const removeLineSet = new Set<number>();
  for (const s of parsed.stmts) {
    if (selectedIndices.has(s.index) || (s.isImport && !keptFromImports.has(s.index))) {
      for (let ln = s.startLine; ln <= s.endLine; ln++) removeLineSet.add(ln);
    }
  }

  const keptLines = lines.filter((_, idx) => !removeLineSet.has(idx + 1));
  const bridgeLine = (reexport || fromUsesExtracted) && extractedList.length > 0
    ? `from ${toImportTarget} import ${extractedList.join(", ")}`
    : undefined;

  if (bridgeLine) {
    // Place after the last remaining import line (or after leading module docstring / comments)
    let insertAt = 0;
    for (let i = 0; i < keptLines.length; i++) {
      const t = keptLines[i]!.trim();
      if (/^(?:import\s+|from\s+\S+\s+import\s+)/.test(t)) insertAt = i + 1;
    }
    keptLines.splice(insertAt, 0, bridgeLine);
  }

  const newFromText = `${keptLines.join("\n").replace(/\n{4,}/g, "\n\n\n").trim()}\n`;

  return {
    newFromText,
    newToText,
    extractedSymbols: extractedList,
    sharedHelpers,
    warnings,
  };
}

/** Clean top-level block move for Rust (`.rs`) and Go (`.go`). */
function planRustOrGoExtraction(params: {
  fromAbs: string;
  toAbs: string;
  sourceText: string;
  existingToText?: string;
  selector: ParsedFromSelector;
  reexport: boolean;
}): ExtractPlan {
  const { fromAbs, toAbs, sourceText, existingToText, selector, reexport } = params;
  const ext = extname(fromAbs).toLowerCase();
  const isGo = ext === ".go";
  const lines = sourceText.split("\n");

  const topBlocks: Array<{ name: string; startLine: number; endLine: number }> = [];
  const declRe = isGo
    ? /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*[([<]|^type\s+([A-Za-z_][A-Za-z0-9_]*)\b/
    : /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:fn|struct|enum|trait|type|const)\s+([A-Za-z_][A-Za-z0-9_]*)\b/;

  for (let i = 0; i < lines.length; i++) {
    const m = declRe.exec(lines[i]!);
    if (!m) continue;
    const name = m[1] ?? m[2];
    if (!name) continue;
    let depth = 0;
    let opened = false;
    let endIdx = i;
    for (let j = i; j < lines.length; j++) {
      const ln = lines[j]!;
      for (let k = 0; k < ln.length; k++) {
        if (ln[k] === "{") { depth++; opened = true; }
        else if (ln[k] === "}") depth--;
      }
      endIdx = j;
      if (opened && depth <= 0) break;
      if (!opened && ln.trimEnd().endsWith(";")) break;
    }
    topBlocks.push({ name, startLine: i + 1, endLine: endIdx + 1 });
    i = endIdx;
  }

  let selected: Array<{ name: string; startLine: number; endLine: number }> = [];
  if (selector.symbols && selector.symbols.length > 0) {
    const wanted = new Set(selector.symbols);
    selected = topBlocks.filter(b => wanted.has(b.name));
    const found = new Set(selected.map(b => b.name));
    const missing = selector.symbols.filter(n => !found.has(n));
    if (missing.length > 0) {
      throw new Error(`Symbol(s) not found at top level of ${basename(fromAbs)}: ${missing.join(", ")}.`);
    }
  } else if (selector.range) {
    const { start, end } = selector.range;
    selected = topBlocks.filter(b => b.endLine >= start && b.startLine <= end);
    if (selected.length === 0) {
      selected = [{ name: `lines_${start}_${end}`, startLine: start, endLine: end }];
    }
  }

  const removeLines = new Set<number>();
  const extractedChunks: string[] = [];
  for (const blk of selected) {
    for (let ln = blk.startLine; ln <= blk.endLine; ln++) removeLines.add(ln);
    let chunk = lines.slice(blk.startLine - 1, blk.endLine).join("\n");
    if (!isGo && !/^\s*pub\b/.test(chunk)) {
      chunk = `pub(crate) ${chunk}`;
    }
    extractedChunks.push(chunk);
  }

  const headerLines = isGo
    ? lines.filter(l => /^package\s+/.test(l))
    : lines.filter(l => /^use\s+/.test(l));

  const toParts: string[] = [];
  if (existingToText && existingToText.trim()) {
    toParts.push(existingToText.trimEnd());
  } else if (headerLines.length > 0) {
    toParts.push(headerLines.join("\n"));
  }
  toParts.push(extractedChunks.join("\n\n"));
  const newToText = `${toParts.filter(Boolean).join("\n\n")}\n`;

  const keptFrom = lines.filter((_, idx) => !removeLines.has(idx + 1));
  if (!isGo) {
    const modStem = basename(toAbs, extname(toAbs));
    const symList = selected.map(s => s.name).filter(n => !n.startsWith("lines_"));
    const modLines = [`mod ${modStem};`];
    if (symList.length > 0) {
      modLines.push(`${reexport ? "pub " : ""}use ${modStem}::{${symList.join(", ")}};`);
    }
    keptFrom.unshift(...modLines, "");
  }
  const newFromText = `${keptFrom.join("\n").replace(/\n{3,}/g, "\n\n").trim()}\n`;

  return {
    newFromText,
    newToText,
    extractedSymbols: selected.map(s => s.name),
    sharedHelpers: [],
    warnings: [],
  };
}

/**
 * 1-call behavior-locked `refactor.extract`:
 * Extracts top-level symbols or a line range from `from` into `to`, wires minimal imports & re-exports,
 * seeds `SnapshotStore` `#HASH`es, runs `lsp_validate` + optional `verify`, and rolls back atomically on failure.
 */
export async function refactorExtractModule(params: RefactorExtractParams): Promise<RefactorExtractResult> {
  const rawCwd = params.cwd ? resolve(expandTilde(params.cwd)) : process.cwd();
  const cwd = existsSync(rawCwd) ? canonicalExistingPath(rawCwd) : rawCwd;
  const reexport = params.reexport !== false;
  const warnings: string[] = [];

  const fail = (error: string, extra: Partial<RefactorExtractResult> = {}): RefactorExtractResult => ({
    ok: false,
    status: "error",
    from: { path: params.from, removedSymbols: [], ...(extra.from ?? {}) },
    to: { path: params.to, extractedSymbols: [], ...(extra.to ?? {}) },
    reexported: reexport,
    warnings: extra.warnings ?? warnings,
    ...(extra.rolledBack ? { rolledBack: true } : {}),
    ...(extra.lsp ? { lsp: extra.lsp } : {}),
    ...(extra.verify ? { verify: extra.verify } : {}),
    text: `[refactor.extract] ERROR: ${error}`,
    error,
  });

  let selector: ParsedFromSelector;
  try {
    selector = parseExtractFromSelector(params.from, params.symbols);
  } catch (err: any) {
    return fail(err?.message ?? String(err));
  }

  if (!params.to || !String(params.to).trim()) {
    return fail("refactor.extract requires a non-empty `to` target file path.");
  }

  const fromAbsRaw = resolve(cwd, expandTilde(selector.filePath));
  if (!existsSync(fromAbsRaw)) {
    return fail(`Source file does not exist: ${selector.filePath}`);
  }
  const fromAbs = canonicalExistingPath(fromAbsRaw);
  const toAbsRaw = resolve(cwd, expandTilde(params.to.trim()));
  const toAbs = existsSync(toAbsRaw)
    ? canonicalExistingPath(toAbsRaw)
    : existsSync(dirname(toAbsRaw))
      ? join(canonicalExistingPath(dirname(toAbsRaw)), basename(toAbsRaw))
      : toAbsRaw;

  if (fromAbs === toAbs) {
    return fail("Source `from` and destination `to` cannot be the same file.");
  }
  if (isSecretWorkspacePath(fromAbs) || isSecretWorkspacePath(toAbs)) {
    return fail("Refused extraction touching a protected/secret workspace path.");
  }

  const projectRoot = detectProjectRoot(fromAbs).root;
  if (!isInsideRoot(projectRoot, fromAbs) || !isInsideRoot(projectRoot, toAbs)) {
    // Allow temp dirs outside git root if both live inside cwd
    if (!isInsideRoot(cwd, fromAbs) || !isInsideRoot(cwd, toAbs)) {
      return fail("Both `from` and `to` must reside inside the workspace root.");
    }
  }

  const fromRel = toPosix(relative(cwd, fromAbs)) || basename(fromAbs);
  const toRel = toPosix(relative(cwd, toAbs)) || basename(toAbs);

  const originalFromRaw = readFileSync(fromAbs, "utf8");
  const normalizedFrom = normalizeToLF(stripBom(originalFromRaw).text);
  const beforeFromHash = computeTag(normalizedFrom);

  const toExisted = existsSync(toAbs);
  const originalToRaw = toExisted ? readFileSync(toAbs, "utf8") : undefined;
  const normalizedExistingTo = originalToRaw !== undefined ? normalizeToLF(stripBom(originalToRaw).text) : undefined;

  const ext = extname(fromAbs).toLowerCase();
  let plan: ExtractPlan;
  try {
    if ([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"].includes(ext)) {
      plan = await planTypeScriptExtraction({
        fromAbs,
        toAbs,
        sourceText: normalizedFrom,
        existingToText: normalizedExistingTo,
        selector,
        reexport,
      });
    } else if (ext === ".py" || ext === ".pyi") {
      plan = planPythonExtraction({
        fromAbs,
        toAbs,
        sourceText: normalizedFrom,
        existingToText: normalizedExistingTo,
        selector,
        reexport,
      });
    } else if (ext === ".rs" || ext === ".go") {
      plan = planRustOrGoExtraction({
        fromAbs,
        toAbs,
        sourceText: normalizedFrom,
        existingToText: normalizedExistingTo,
        selector,
        reexport,
      });
    } else {
      return fail(`Unsupported file extension for refactor.extract: ${ext || "(none)"}`);
    }
  } catch (err: any) {
    return fail(err?.message ?? String(err), { from: { path: fromRel, beforeHash: beforeFromHash, removedSymbols: [] }, to: { path: toRel, extractedSymbols: [] } });
  }

  warnings.push(...plan.warnings);

  const rollback = () => {
    try { writeFileSync(fromAbs, originalFromRaw, "utf8"); } catch {}
    try {
      if (toExisted && originalToRaw !== undefined) writeFileSync(toAbs, originalToRaw, "utf8");
      else if (existsSync(toAbs)) unlinkSync(toAbs);
    } catch {}
  };

  // Write both files atomically (create parent dir for `to` if needed)
  try {
    mkdirSync(dirname(toAbs), { recursive: true });
    writeFileSync(toAbs, plan.newToText, "utf8");
    writeFileSync(fromAbs, plan.newFromText, "utf8");
  } catch (err: any) {
    rollback();
    return fail(`Failed writing extracted files: ${err?.message ?? String(err)}`, { rolledBack: true });
  }

  // Gate 1: Tree-sitter syntax validation on both files
  try {
    const synFrom = await validateLandedSyntax({ path: fromAbs, beforeText: normalizedFrom, afterText: plan.newFromText, signal: params.signal });
    if (synFrom.status === "syntax_error") {
      rollback();
      return fail(`Syntax regression in ${fromRel} after extraction: ${synFrom.summary ?? "parse error"}`, { rolledBack: true });
    }
    const synTo = await validateLandedSyntax({ path: toAbs, beforeText: normalizedExistingTo ?? "", afterText: plan.newToText, signal: params.signal });
    if (synTo.status === "syntax_error") {
      rollback();
      return fail(`Syntax error in extracted ${toRel}: ${synTo.summary ?? "parse error"}`, { rolledBack: true });
    }
  } catch {
    // Fail open if native syntax parser unavailable on exotic extension
  }

  // Gate 2: Scoped LSP validation on `[from, to]` (rolls back if LSP reports errors!)
  let lspSummary: RefactorExtractResult["lsp"];
  if (!params.skipLsp) {
    try {
      const lspRes = await validateLspPaths({
        cwd,
        paths: [fromAbs, toAbs],
        deadlineMs: Math.min(12_000, params.timeoutMs ?? 12_000),
        signal: params.signal,
      });
      const errDiags: Array<{ path: string; line: number; message: string }> = [];
      let checked = 0;
      for (const f of lspRes.files) {
        if (f.status === "clean" || f.status === "diagnostics") checked++;
        if (f.status === "diagnostics") {
          for (const d of f.diagnostics) {
            if (d.severity !== undefined && d.severity !== 1) continue;
            const line = Number((d.range as any)?.start?.line ?? 0) + 1;
            errDiags.push({ path: f.path, line, message: String(d.message ?? "LSP error") });
          }
        }
      }
      lspSummary = {
        clean: errDiags.length === 0,
        checked,
        errors: errDiags.length,
        ...(errDiags.length > 0 ? { diagnostics: errDiags.slice(0, 8) } : {}),
      };
      if (errDiags.length > 0) {
        rollback();
        const detail = errDiags.slice(0, 4).map(d => `${d.path}:${d.line} ${d.message}`).join("; ");
        return fail(`LSP validation failed (${errDiags.length} error(s)); rolled back both files: ${detail}`, {
          rolledBack: true,
          lsp: lspSummary,
        });
      }
    } catch {
      // Fail open if LSP server isn't installed in environment
    }
  }

  // Gate 3: Optional `verify` shell command (atomic rollback on non-zero exit!)
  let verifySummary: RefactorExtractResult["verify"];
  if (typeof params.verify === "string" && params.verify.trim().length > 0) {
    const cmd = params.verify.trim();
    try {
      const res = await execFileP("/bin/sh", ["-lc", cmd], {
        cwd,
        timeout: Math.min(60_000, params.timeoutMs ?? 60_000),
        maxBuffer: 2 * 1024 * 1024,
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
      });
      verifySummary = {
        ok: true,
        exitCode: 0,
        output: `${res.stdout ?? ""}${res.stderr ?? ""}`.trim().slice(0, 2000),
        command: cmd,
      };
    } catch (err: any) {
      rollback();
      const exitCode = typeof err?.code === "number" ? err.code : 1;
      const output = `${err?.stdout ?? ""}\n${err?.stderr ?? ""}`.trim().slice(0, 2000);
      verifySummary = { ok: false, exitCode, output, command: cmd };
      const preview = output ? ` (${output.slice(0, 240).replace(/\s+/g, " ")})` : "";
      return fail(`verify command failed (exit ${exitCode}); rolled back both ${fromRel} and ${toRel}.${preview}`, {
        rolledBack: true,
        lsp: lspSummary,
        verify: verifySummary,
      });
    }
  }

  // Seed SnapshotStore #HASHes for BOTH `from` and `to` and invalidate caches!
  const canonFrom = canonicalExistingPath(fromAbs);
  const canonTo = canonicalExistingPath(toAbs);
  const fromSnap = snapshots.record(canonFrom, plan.newFromText, Array.from({ length: plan.newFromText.split("\n").length }, (_, i) => i + 1));
  const toSnap = snapshots.record(canonTo, plan.newToText, Array.from({ length: plan.newToText.split("\n").length }, (_, i) => i + 1));

  invalidateCorpusCache(cwd);
  invalidateEdgesCache(cwd);
  clearEdgesFooterShown(canonFrom);
  clearEdgesFooterShown(canonTo);
  syncGraphPathsInBackground(projectRoot, [canonFrom, canonTo]);

  const summaryLines = [
    `[refactor.extract] Extracted ${plan.extractedSymbols.length} symbol(s) [${plan.extractedSymbols.join(", ")}]`,
    `  from: [${fromRel}#${fromSnap.tag}] (was #${beforeFromHash}${reexport ? ", re-exported" : ""})`,
    `  to:   [${toRel}#${toSnap.tag}]`,
  ];
  if (lspSummary && lspSummary.checked > 0) {
    summaryLines.push(`  lsp:  clean (${lspSummary.checked} file(s) checked)`);
  }
  if (verifySummary) {
    summaryLines.push(`  verify: PASS (${verifySummary.command})`);
  }
  for (const w of warnings) {
    summaryLines.push(`  ⚠ ${w}`);
  }

  return {
    ok: true,
    status: "success",
    from: {
      path: fromRel,
      beforeHash: beforeFromHash,
      hash: fromSnap.tag,
      removedSymbols: plan.extractedSymbols,
    },
    to: {
      path: toRel,
      hash: toSnap.tag,
      extractedSymbols: plan.extractedSymbols,
    },
    reexported: reexport,
    ...(plan.sharedHelpers.length > 0 ? { sharedHelpers: plan.sharedHelpers } : {}),
    warnings,
    ...(lspSummary ? { lsp: lspSummary } : {}),
    ...(verifySummary ? { verify: verifySummary } : {}),
    text: summaryLines.join("\n"),
  };
}
