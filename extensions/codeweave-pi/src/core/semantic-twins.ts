// Semantic-Twin (`sibling_field`) Mutant Extraction & Anti-Equivalent-Mutant Filters.
// - TS/JS: TypeScript Compiler AST (`ts.createSourceFile`) + local imported type schemas.
// - Python/Rust/Go/polyglot: `pi-nav` native AST outlines (`pi_nav_outline`) +
//   `resolveImportsWithPiNav` — zero regex shadow parsers for structure!
// - Hard anti-equivalent-mutant filters:
//   1. Never inside strings, comments, type annotations, declarations, or assignment LHS.
//   2. Skip diagnostic/logging/error-message sinks (`console.*`, `log.*`, `logger.*`,
//      `logging.*`, `fmt.Errorf`, `panic!`, `raise ...Error(...)`, etc.).
//   3. Skip commutative binary self-swaps (`recv.a + recv.b`, `recv.a == recv.b`, etc.),
//      while preserving non-commutative directional expressions (`watermark - session.start`).
//   4. Reject declared type mismatches and non-twin fields on god-objects (`> 8` fields).

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, join, relative, resolve } from "node:path";
import type * as TypeScriptModule from "typescript";

import { callPiNav, resolveImportsWithPiNav } from "./pi-nav-native.ts";
import { blankOutStringsAndComments } from "./source-mask.ts";
import { validateLandedSyntax } from "./syntax-validation.ts";
import { normalizeToLF, stripBom } from "./text-normalize.ts";

const requireTs = createRequire(import.meta.url);
let cachedTs: typeof TypeScriptModule | null | undefined;

function loadTypeScript(): typeof TypeScriptModule | null {
  if (cachedTs !== undefined) return cachedTs;
  try {
    cachedTs = requireTs("typescript") as typeof TypeScriptModule;
  } catch {
    cachedTs = null;
  }
  return cachedTs;
}

const MAX_AUX_FILE_BYTES = 256 * 1024;
const MAX_IMPORTED_FILES = 6;
const MAX_SMALL_STRUCT_FIELDS = 8;

export interface FieldDecl {
  name: string;
  type?: string;
}

export interface TypeSchema {
  name: string;
  fields: FieldDecl[];
}

export interface TwinMutantCandidate {
  file: string;
  line: number;
  priority: number;
  score: number;
  original: string;
  mutated: string;
  mutatedContent: string;
  twinFrom: string;
  twinTo: string;
  mutatedField: string;
}

const SEMANTIC_TWIN_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["start", "end"],
  ["min", "max"],
  ["created_at", "updated_at"],
  ["createdAt", "updatedAt"],
  ["first", "last"],
  ["prev", "next"],
  ["old", "new"],
  ["before", "after"],
  ["src", "dst"],
  ["from", "to"],
  ["lo", "hi"],
  ["width", "height"],
  ["left", "right"],
  ["head", "tail"],
  ["begin", "end"],
  ["open", "close"],
  ["read", "write"],
];

const EXACT_TWIN_MAP = new Map<string, Set<string>>();
for (const [a, b] of SEMANTIC_TWIN_PAIRS) {
  const la = a.toLowerCase();
  const lb = b.toLowerCase();
  if (!EXACT_TWIN_MAP.has(la)) EXACT_TWIN_MAP.set(la, new Set());
  if (!EXACT_TWIN_MAP.has(lb)) EXACT_TWIN_MAP.set(lb, new Set());
  EXACT_TWIN_MAP.get(la)!.add(lb);
  EXACT_TWIN_MAP.get(lb)!.add(la);
}

const EXCLUDED_GENERIC_FIELDS = new Set([
  "id", "uid", "uuid", "key", "name", "label", "type", "kind", "tag", "tags",
  "version", "meta", "metadata", "description", "desc", "title", "slug",
  "created_by", "updated_by", "createdby", "updatedby",
]);

const STATIC_TYPE_EXTS = new Set([
  ".ts", ".tsx", ".mts", ".cts", ".rs", ".go", ".java", ".cs", ".swift", ".kt", ".c", ".cc", ".cpp", ".h", ".hpp",
]);

function splitIdentifierTokens(ident: string): string[] {
  return ident
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split("_")
    .filter(Boolean);
}

/** True when `a` and `b` are exact or single-token-stem bidirectional semantic twins. */
export function isSemanticTwinPair(a: string, b: string): boolean {
  if (!a || !b || a === b) return false;
  const la = a.toLowerCase();
  const lb = b.toLowerCase();
  if (EXACT_TWIN_MAP.get(la)?.has(lb)) return true;

  const ta = splitIdentifierTokens(a);
  const tb = splitIdentifierTokens(b);
  if (ta.length !== tb.length || ta.length < 2) return false;
  let diffIdx = -1;
  for (let i = 0; i < ta.length; i++) {
    if (ta[i] !== tb[i]) {
      if (diffIdx !== -1) return false;
      diffIdx = i;
    }
  }
  if (diffIdx === -1) return false;
  return EXACT_TWIN_MAP.get(ta[diffIdx]!)?.has(tb[diffIdx]!) ?? false;
}

function isExcludedGenericField(name: string): boolean {
  if (!name || name.startsWith("_")) return true;
  return EXCLUDED_GENERIC_FIELDS.has(name.toLowerCase());
}

function normalizeDeclaredType(raw?: string): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw
    .replace(/\breadonly\b/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || undefined;
}

/**
 * Score a candidate sibling field replacement (`field` -> `sib`).
 * Returns `0` when rejected (declared type mismatch, god-object non-twin, or metadata exclusion).
 */
export function scoreSiblingCandidate(
  field: FieldDecl,
  sib: FieldDecl,
  totalStructFields: number,
  isStaticLang: boolean,
  hasDeclaredStruct: boolean,
): number {
  if (!field.name || !sib.name || field.name === sib.name) return 0;

  const fType = normalizeDeclaredType(field.type);
  const sType = normalizeDeclaredType(sib.type);
  // Strict declared type compatibility gate: never suggest known mismatched types.
  if (fType && sType && fType !== sType) return 0;

  const sameDeclaredType = Boolean(fType && sType && fType === sType);
  const isTwin = isSemanticTwinPair(field.name, sib.name);
  const isSmallStruct = totalStructFields > 0 && totalStructFields <= MAX_SMALL_STRUCT_FIELDS;

  if (isTwin) {
    return (sameDeclaredType ? 100 : 0) + 80 + (isSmallStruct && hasDeclaredStruct ? 40 : 0);
  }

  // Non-twin candidates require a declared small struct (<= 8 fields) and non-metadata names.
  if (!hasDeclaredStruct || !isSmallStruct) return 0;
  if (isExcludedGenericField(field.name) || isExcludedGenericField(sib.name)) return 0;

  if (isStaticLang) {
    if (!sameDeclaredType) return 0;
    return 100 + 40;
  }

  // Dynamic languages (Python, JS, Ruby): same annotated type OR unannotated sibling on <=8 field class
  if (sameDeclaredType) return 100 + 40;
  if (!fType && !sType) return 40;
  return 0;
}

function readSafeFile(absPath: string, baseOverrides?: Record<string, string | null>, relPath?: string): string | undefined {
  if (relPath && baseOverrides && Object.prototype.hasOwnProperty.call(baseOverrides, relPath)) {
    const ov = baseOverrides[relPath];
    return ov === null ? undefined : normalizeToLF(stripBom(ov).text);
  }
  try {
    if (!existsSync(absPath)) return undefined;
    const st = statSync(absPath);
    if (!st.isFile() || st.size > MAX_AUX_FILE_BYTES) return undefined;
    return normalizeToLF(stripBom(readFileSync(absPath, "utf8")).text);
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// TS / JS AST-based Semantic Twin Extraction
// ---------------------------------------------------------------------------

function isJsTsInsideTypeContext(ts: typeof TypeScriptModule, node: TypeScriptModule.Node): boolean {
  let cur: TypeScriptModule.Node | undefined = node.parent;
  while (cur) {
    if (
      ts.isTypeNode(cur)
      || ts.isTypeAliasDeclaration(cur)
      || ts.isInterfaceDeclaration(cur)
      || ts.isImportDeclaration(cur)
      || ts.isExportDeclaration(cur)
    ) {
      return true;
    }
    cur = cur.parent;
  }
  return false;
}

const JS_TS_DIAGNOSTIC_CALLEE_RE = /^(?:console|log|logger|debug|pino|winston|bunyan)\.[A-Za-z_$][\w$]*$|^(?:log|logger|debug|warn|error|info|trace|format|inspect)$/i;

function isInsideJsTsDiagnosticSink(ts: typeof TypeScriptModule, sf: TypeScriptModule.SourceFile, node: TypeScriptModule.Node): boolean {
  let cur: TypeScriptModule.Node | undefined = node.parent;
  while (cur) {
    if (ts.isThrowStatement(cur)) return true;
    if (ts.isNewExpression(cur)) {
      const exprText = cur.expression.getText(sf).trim();
      if (/Error$/.test(exprText)) return true;
    }
    if (ts.isCallExpression(cur)) {
      const calleeText = cur.expression.getText(sf).trim();
      if (JS_TS_DIAGNOSTIC_CALLEE_RE.test(calleeText)) return true;
      if (/\.(?:debug|info|warn|error|fatal|trace|log)$/.test(calleeText) && /(?:log|logger|console|diag|audit)/i.test(calleeText)) {
        return true;
      }
      if (/Error$/.test(calleeText)) return true;
    }
    cur = cur.parent;
  }
  return false;
}

function isJsTsAssignmentTarget(ts: typeof TypeScriptModule, node: TypeScriptModule.PropertyAccessExpression): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) {
    return parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken;
  }
  if (ts.isBinaryExpression(parent) && parent.left === node) {
    const k = parent.operatorToken.kind;
    return (
      k === ts.SyntaxKind.EqualsToken
      || k === ts.SyntaxKind.PlusEqualsToken
      || k === ts.SyntaxKind.MinusEqualsToken
      || k === ts.SyntaxKind.AsteriskEqualsToken
      || k === ts.SyntaxKind.SlashEqualsToken
      || k === ts.SyntaxKind.PercentEqualsToken
      || k === ts.SyntaxKind.AmpersandAmpersandEqualsToken
      || k === ts.SyntaxKind.BarBarEqualsToken
      || k === ts.SyntaxKind.QuestionQuestionEqualsToken
    );
  }
  return false;
}

function isJsTsCommutativeOperator(ts: typeof TypeScriptModule, opKind: TypeScriptModule.SyntaxKind): boolean {
  return (
    opKind === ts.SyntaxKind.PlusToken
    || opKind === ts.SyntaxKind.AsteriskToken
    || opKind === ts.SyntaxKind.EqualsEqualsToken
    || opKind === ts.SyntaxKind.ExclamationEqualsToken
    || opKind === ts.SyntaxKind.EqualsEqualsEqualsToken
    || opKind === ts.SyntaxKind.ExclamationEqualsEqualsToken
    || opKind === ts.SyntaxKind.AmpersandAmpersandToken
    || opKind === ts.SyntaxKind.BarBarToken
    || opKind === ts.SyntaxKind.AmpersandToken
    || opKind === ts.SyntaxKind.BarToken
    || opKind === ts.SyntaxKind.CaretToken
  );
}

function collectJsTsSchemasFromSourceFile(
  ts: typeof TypeScriptModule,
  sf: TypeScriptModule.SourceFile,
  schemas: Map<string, TypeSchema>,
): void {
  const addSchema = (name: string, fields: FieldDecl[]) => {
    if (!name || fields.length === 0) return;
    const dedup = new Map<string, FieldDecl>();
    for (const f of fields) {
      const existing = dedup.get(f.name);
      if (!existing || (!existing.type && f.type)) dedup.set(f.name, f);
    }
    schemas.set(name, { name, fields: [...dedup.values()] });
  };

  const extractMembers = (members: readonly TypeScriptModule.TypeElement[]): FieldDecl[] => {
    const fields: FieldDecl[] = [];
    for (const m of members) {
      if (ts.isPropertySignature(m) && (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name))) {
        const name = m.name.text;
        const type = m.type ? normalizeDeclaredType(m.type.getText(sf)) : undefined;
        fields.push({ name, type });
      }
    }
    return fields;
  };

  const visit = (node: TypeScriptModule.Node) => {
    if (ts.isInterfaceDeclaration(node)) {
      addSchema(node.name.text, extractMembers(node.members));
    } else if (ts.isTypeAliasDeclaration(node) && ts.isTypeLiteralNode(node.type)) {
      addSchema(node.name.text, extractMembers(node.type.members));
    } else if (ts.isClassDeclaration(node) && node.name) {
      const fields: FieldDecl[] = [];
      for (const m of node.members) {
        if (ts.isPropertyDeclaration(m) && (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name))) {
          const type = m.type ? normalizeDeclaredType(m.type.getText(sf)) : undefined;
          fields.push({ name: m.name.text, type });
        } else if (ts.isConstructorDeclaration(m)) {
          for (const p of m.parameters) {
            if (ts.isIdentifier(p.name) && p.modifiers?.some(mod =>
              mod.kind === ts.SyntaxKind.PublicKeyword
              || mod.kind === ts.SyntaxKind.PrivateKeyword
              || mod.kind === ts.SyntaxKind.ProtectedKeyword
              || mod.kind === ts.SyntaxKind.ReadonlyKeyword
            )) {
              const type = p.type ? normalizeDeclaredType(p.type.getText(sf)) : undefined;
              fields.push({ name: p.name.text, type });
            }
          }
          if (m.body) {
            const scanCtor = (n: TypeScriptModule.Node) => {
              if (
                ts.isBinaryExpression(n)
                && n.operatorToken.kind === ts.SyntaxKind.EqualsToken
                && ts.isPropertyAccessExpression(n.left)
                && n.left.expression.kind === ts.SyntaxKind.ThisKeyword
              ) {
                fields.push({ name: n.left.name.text });
              }
              ts.forEachChild(n, scanCtor);
            };
            scanCtor(m.body);
          }
        }
      }
      addSchema(node.name.text, fields);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

function parseTsSourceFile(ts: typeof TypeScriptModule, relPath: string, text: string): TypeScriptModule.SourceFile {
  const ext = extname(relPath).toLowerCase();
  const scriptKind = ext === ".tsx"
    ? ts.ScriptKind.TSX
    : ext === ".jsx"
      ? ts.ScriptKind.JSX
      : (ext === ".ts" || ext === ".mts" || ext === ".cts")
        ? ts.ScriptKind.TS
        : ts.ScriptKind.JS;
  return ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, scriptKind);
}

function collectJsTsReceiverTypes(
  ts: typeof TypeScriptModule,
  sf: TypeScriptModule.SourceFile,
): Map<string, string> {
  const bindings = new Map<string, string>();
  const unwrapTypeName = (typeNode?: TypeScriptModule.TypeNode): string | undefined => {
    if (!typeNode) return undefined;
    if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
      const n = typeNode.typeName.text;
      if ((n === "Readonly" || n === "Partial" || n === "Required") && typeNode.typeArguments?.[0]) {
        return unwrapTypeName(typeNode.typeArguments[0]);
      }
      return n;
    }
    if (ts.isUnionTypeNode(typeNode)) {
      for (const t of typeNode.types) {
        const inner = unwrapTypeName(t);
        if (inner) return inner;
      }
    }
    return undefined;
  };
  const visit = (node: TypeScriptModule.Node) => {
    if (ts.isParameter(node) && ts.isIdentifier(node.name)) {
      const t = unwrapTypeName(node.type);
      if (t) bindings.set(node.name.text, t);
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      const t = unwrapTypeName(node.type);
      if (t) {
        bindings.set(node.name.text, t);
      } else if (node.initializer && ts.isNewExpression(node.initializer) && ts.isIdentifier(node.initializer.expression)) {
        bindings.set(node.name.text, node.initializer.expression.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return bindings;
}

function matchSchemaByNameOrField(
  receiverName: string,
  fieldName: string,
  receiverTypes: ReadonlyMap<string, string>,
  schemas: ReadonlyMap<string, TypeSchema>,
): TypeSchema | undefined {
  const explicitType = receiverTypes.get(receiverName);
  if (explicitType) {
    const exact = schemas.get(explicitType);
    if (exact && exact.fields.some(f => f.name === fieldName)) return exact;
  }
  const normRecv = receiverName.replace(/_/g, "").toLowerCase();
  for (const schema of schemas.values()) {
    if (schema.name.replace(/_/g, "").toLowerCase() === normRecv && schema.fields.some(f => f.name === fieldName)) {
      return schema;
    }
  }
  // If exactly one known schema defines `fieldName`, use it (common for short param names like `s`, `w`, `cfg`)
  const matching = [...schemas.values()].filter(s => s.fields.some(f => f.name === fieldName));
  if (matching.length === 1) return matching[0];
  return undefined;
}

export async function synthesizeJsTsTwinMutants(params: {
  root: string;
  relPath: string;
  sourceText: string;
  modifiedLines: ReadonlySet<number>;
  baseOverrides?: Record<string, string | null>;
  signal?: AbortSignal;
}): Promise<TwinMutantCandidate[]> {
  const ts = loadTypeScript();
  if (!ts) return [];

  const ext = extname(params.relPath).toLowerCase();
  const isStaticLang = STATIC_TYPE_EXTS.has(ext);
  const sf = parseTsSourceFile(ts, params.relPath, params.sourceText);
  const schemas = new Map<string, TypeSchema>();
  collectJsTsSchemasFromSourceFile(ts, sf, schemas);

  // Pull type schemas from local imported TS/JS files via pi-nav import resolution
  const importedPaths = await resolveLocalImportedPaths(params.root, params.relPath, params.signal);
  for (const impRel of importedPaths) {
    const impText = readSafeFile(resolve(params.root, impRel), params.baseOverrides, impRel);
    if (!impText) continue;
    try {
      const impSf = parseTsSourceFile(ts, impRel, impText);
      collectJsTsSchemasFromSourceFile(ts, impSf, schemas);
    } catch {}
  }

  const receiverTypes = collectJsTsReceiverTypes(ts, sf);
  // Collect all property names accessed on each receiver identifier across the file (for dynamic JS fallback)
  const observedByRecv = new Map<string, Set<string>>();
  const collectObserved = (node: TypeScriptModule.Node) => {
    if (ts.isPropertyAccessExpression(node) && !isJsTsInsideTypeContext(ts, node)) {
      const isCall = ts.isCallExpression(node.parent) && node.parent.expression === node;
      if (!isCall) {
        const recv = node.expression.getText(sf).trim();
        if (/^[A-Za-z_$][\w$]*$/.test(recv)) {
          let set = observedByRecv.get(recv);
          if (!set) { set = new Set(); observedByRecv.set(recv, set); }
          set.add(node.name.text);
        }
      }
    }
    ts.forEachChild(node, collectObserved);
  };
  collectObserved(sf);

  const lines = params.sourceText.split("\n");
  const candidates: TwinMutantCandidate[] = [];
  const seenKeys = new Set<string>();

  const findEnclosingClassName = (node: TypeScriptModule.Node): string | undefined => {
    let cur: TypeScriptModule.Node | undefined = node.parent;
    while (cur) {
      if (ts.isClassDeclaration(cur) && cur.name) return cur.name.text;
      cur = cur.parent;
    }
    return undefined;
  };
  const subtreeHasReceiverField = (sub: TypeScriptModule.Node, targetRecv: string, targetField: string): boolean => {
    let found = false;
    const walkSub = (n: TypeScriptModule.Node): void => {
      if (found) return;
      if (ts.isFunctionLike(n) || ts.isClassLike(n)) return;
      if (ts.isPropertyAccessExpression(n) && !isJsTsInsideTypeContext(ts, n)) {
        if (n.name.text === targetField && n.expression.getText(sf).trim() === targetRecv) {
          found = true;
          return;
        }
      }
      ts.forEachChild(n, walkSub);
    };
    walkSub(sub);
    return found;
  };

  const isConstrainedInEnclosingBooleanChain = (
    startNode: TypeScriptModule.PropertyAccessExpression,
    targetRecv: string,
    candidateField: string,
  ): boolean => {
    let child: TypeScriptModule.Node = startNode;
    let parent: TypeScriptModule.Node | undefined = startNode.parent;
    while (parent) {
      if (ts.isBinaryExpression(parent)) {
        const op = parent.operatorToken.kind;
        if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.BarBarToken) {
          const siblingSide = parent.left === child ? parent.right : parent.left;
          if (subtreeHasReceiverField(siblingSide, targetRecv, candidateField)) return true;
        }
      } else if (
        !ts.isParenthesizedExpression(parent)
        && !ts.isPrefixUnaryExpression(parent)
        && !ts.isCallExpression(parent)
        && !ts.isElementAccessExpression(parent)
        && !ts.isConditionalExpression(parent)
      ) {
        break;
      }
      child = parent;
      parent = parent.parent;
    }
    return false;
  };

  const visit = (node: TypeScriptModule.Node) => {
    if (ts.isPropertyAccessExpression(node) && !isJsTsInsideTypeContext(ts, node)) {
      const nameStart = node.name.getStart(sf);
      const nameEnd = node.name.getEnd();
      const lineNo = sf.getLineAndCharacterOfPosition(nameStart).line + 1;
      if (params.modifiedLines.has(lineNo)) {
        const isCallCallee = ts.isCallExpression(node.parent) && node.parent.expression === node;
        if (!isCallCallee && !isJsTsAssignmentTarget(ts, node) && !isInsideJsTsDiagnosticSink(ts, sf, node)) {
          const recvText = node.expression.getText(sf).trim();
          const fieldName = node.name.text;
          if (/^(?:this|[A-Za-z_$][\w$]*)$/.test(recvText)) {
            let schema: TypeSchema | undefined;
            if (recvText === "this") {
              const cls = findEnclosingClassName(node);
              if (cls) schema = schemas.get(cls);
            } else {
              schema = matchSchemaByNameOrField(recvText, fieldName, receiverTypes, schemas);
            }

            let fieldDecl: FieldDecl | undefined;
            let pool: FieldDecl[] = [];
            let hasDeclaredStruct = false;

            if (schema) {
              hasDeclaredStruct = true;
              fieldDecl = schema.fields.find(f => f.name === fieldName) ?? { name: fieldName };
              pool = schema.fields;
            } else if (!isStaticLang) {
              const obs = observedByRecv.get(recvText);
              if (obs && obs.size >= 2) {
                fieldDecl = { name: fieldName };
                pool = [...obs].map(n => ({ name: n }));
              }
            }

            if (fieldDecl && pool.length >= 2) {
              const scored: Array<{ sib: string; score: number }> = [];
              for (const sib of pool) {
                if (sib.name === fieldName) continue;
                // Check commutative binary self-swap: `recv.a <comm_op> recv.b`
                if (ts.isBinaryExpression(node.parent) && isJsTsCommutativeOperator(ts, node.parent.operatorToken.kind)) {
                  const other = node.parent.left === node ? node.parent.right : node.parent.left;
                  if (ts.isPropertyAccessExpression(other)) {
                    const otherRecv = other.expression.getText(sf).trim();
                    const otherField = other.name.text;
                    if (otherRecv === recvText && otherField === sib.name) continue;
                  }
                }
                // Never mutate `req.method === "GET" && req.path === "/x"` into tautological `req.method === "GET" && req.method === "/x"`!
                if (isConstrainedInEnclosingBooleanChain(node, recvText, sib.name)) continue;
                const score = scoreSiblingCandidate(fieldDecl, sib, pool.length, isStaticLang, hasDeclaredStruct);
                if (score > 0) scored.push({ sib: sib.name, score });
              }
              scored.sort((a, b) => b.score - a.score || a.sib.localeCompare(b.sib));
              for (const best of scored.slice(0, 2)) {
                const mutatedContent = params.sourceText.slice(0, nameStart) + best.sib + params.sourceText.slice(nameEnd);
                const mutatedLines = mutatedContent.split("\n");
                const origLine = (lines[lineNo - 1] ?? "").trim();
                const mutLine = (mutatedLines[lineNo - 1] ?? "").trim();
                const dedupKey = `${lineNo}:${recvText}.${fieldName}->${best.sib}`;
                if (!origLine || origLine === mutLine || seenKeys.has(dedupKey)) continue;
                seenKeys.add(dedupKey);
                candidates.push({
                  file: params.relPath,
                  line: lineNo,
                  priority: 95,
                  score: best.score,
                  original: origLine,
                  mutated: mutLine,
                  mutatedContent,
                  twinFrom: `${recvText}.${fieldName}`,
                  twinTo: `${recvText}.${best.sib}`,
                  mutatedField: best.sib,
                });
              }
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return candidates;
}

// ---------------------------------------------------------------------------
// Polyglot (Python, Rust, Go, etc.) `pi-nav` Outline-Backed Semantic Twin Extraction
// ---------------------------------------------------------------------------

interface OutlineBlock {
  start: number;
  end: number;
  kind: string;
  label: string;
}

async function fetchPiNavOutlineBlocks(root: string, relPath: string, signal?: AbortSignal): Promise<OutlineBlock[]> {
  try {
    const out = await callPiNav({
      root,
      operation: "pi_nav_outline",
      args: { path: relPath },
      timeoutMs: 1_000,
      signal,
    });
    const blocks = (out.structured?.data as any)?.blocks;
    if (!Array.isArray(blocks)) return [];
    return blocks
      .filter((b: any) => typeof b?.start === "number" && typeof b?.end === "number")
      .map((b: any) => ({
        start: b.start,
        end: b.end,
        kind: String(b.kind ?? ""),
        label: String(b.label ?? ""),
      }));
  } catch {
    return [];
  }
}

async function resolveLocalImportedPaths(root: string, relPath: string, signal?: AbortSignal): Promise<string[]> {
  const out: string[] = [];
  const seen = new Set<string>([relPath]);
  try {
    const res = await resolveImportsWithPiNav({ root, path: relPath, timeoutMs: 1_000, signal });
    for (const imp of res?.imports ?? []) {
      const target = imp.resolvedPath;
      if (target && !seen.has(target)) {
        seen.add(target);
        out.push(target);
        if (out.length >= MAX_IMPORTED_FILES) break;
      }
    }
  } catch {}
  return out;
}

function extractClassNameFromOutlineLabel(label: string): string | undefined {
  // Examples: "class Session", "type Window struct {", "struct Window", "interface Foo"
  const m = /\b(?:class|struct|type|interface|record)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(label);
  return m?.[1];
}

function parsePolyglotSchemasFromOutline(
  ext: string,
  sourceText: string,
  blocks: readonly OutlineBlock[],
): TypeSchema[] {
  const lines = sourceText.split("\n");
  const schemas: TypeSchema[] = [];

  const classBlocks = blocks.filter(b => b.kind === "class" || b.kind === "struct" || b.kind === "interface" || /\b(?:class|struct)\b/.test(b.label));
  const funcBlocks = blocks.filter(b => b.kind === "function" || b.kind === "method");

  for (const cb of classBlocks) {
    const name = extractClassNameFromOutlineLabel(cb.label);
    if (!name) continue;
    const fieldsMap = new Map<string, FieldDecl>();
    const addField = (fName: string, fType?: string) => {
      if (!fName) return;
      const norm = normalizeDeclaredType(fType);
      const prev = fieldsMap.get(fName);
      if (!prev || (!prev.type && norm)) fieldsMap.set(fName, { name: fName, type: norm });
    };

    const nestedFuncs = funcBlocks.filter(fb => fb.start > cb.start && fb.end <= cb.end);

    if (ext === ".py") {
      // 1. Class-body dataclass / TypedDict / Pydantic annotations outside nested functions
      for (let ln = cb.start + 1; ln <= Math.min(cb.end, lines.length); ln++) {
        if (nestedFuncs.some(fb => ln >= fb.start && ln <= fb.end)) continue;
        const raw = lines[ln - 1] ?? "";
        const stripped = raw.replace(/#.*$/, "").trim();
        if (!stripped || stripped.startsWith("@") || stripped.startsWith("def ") || stripped.startsWith("class ")) continue;
        const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([^=]+?)(?:\s*=.*)?$/.exec(stripped);
        if (m) addField(m[1]!, m[2]!);
      }
      // 2. `__init__` `self.field [: type] = ...` assignments
      for (const fb of nestedFuncs) {
        if (!fb.label.includes("__init__")) continue;
        // Also inspect `__init__` parameter annotations (`def __init__(self, start: int, end: int)`)
        const sigText = lines.slice(fb.start - 1, Math.min(fb.end, fb.start + 4)).join(" ");
        const paramTypes = new Map<string, string>();
        for (const pm of sigText.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([A-Za-z_][A-Za-z0-9_\[\], |]*)/g)) {
          if (pm[1] !== "self") paramTypes.set(pm[1]!, pm[2]!.trim());
        }
        for (let ln = fb.start + 1; ln <= Math.min(fb.end, lines.length); ln++) {
          const stripped = (lines[ln - 1] ?? "").replace(/#.*$/, "").trim();
          const m = /^self\.([A-Za-z_][A-Za-z0-9_]*)(?:\s*:\s*([^=]+?))?\s*=\s*([A-Za-z_][A-Za-z0-9_]*)?/.exec(stripped);
          if (m) {
            const explicit = m[2]?.trim();
            const inferredFromParam = !explicit && m[3] ? paramTypes.get(m[3]) : undefined;
            addField(m[1]!, explicit ?? inferredFromParam);
          }
        }
      }
    } else if (ext === ".rs") {
      for (let ln = cb.start + 1; ln <= Math.min(cb.end, lines.length); ln++) {
        const stripped = (lines[ln - 1] ?? "").replace(/\/\/.*$/, "").trim();
        if (!stripped || stripped.startsWith("#[") || stripped === "{" || stripped === "}") continue;
        const m = /^(?:pub(?:\([^)]*\))?\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([^,]+),?$/.exec(stripped);
        if (m) addField(m[1]!, m[2]!);
      }
    } else if (ext === ".go") {
      for (let ln = cb.start + 1; ln <= Math.min(cb.end, lines.length); ln++) {
        const stripped = (lines[ln - 1] ?? "").replace(/\/\/.*$/, "").replace(/`[^`]*`/, "").trim();
        if (!stripped || stripped === "{" || stripped === "}") continue;
        const m = /^([A-Za-z_][A-Za-z0-9_]*(?:\s*,\s*[A-Za-z_][A-Za-z0-9_]*)*)\s+(.+)$/.exec(stripped);
        if (m) {
          const typeStr = m[2]!.trim();
          for (const fName of m[1]!.split(",").map(s => s.trim()).filter(Boolean)) {
            addField(fName, typeStr);
          }
        }
      }
    } else {
      // Generic brace-delimited struct/class fallback (`field: Type` or `Type field;`)
      for (let ln = cb.start + 1; ln <= Math.min(cb.end, lines.length); ln++) {
        if (nestedFuncs.some(fb => ln >= fb.start && ln <= fb.end)) continue;
        const stripped = (lines[ln - 1] ?? "").replace(/\/\/.*$/, "").trim();
        const m = /^(?:public|private|protected|val|var|let|final|readonly)?\s*([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([^;,=]+)/.exec(stripped);
        if (m) addField(m[1]!, m[2]!);
      }
    }

    if (fieldsMap.size > 0) {
      schemas.push({ name, fields: [...fieldsMap.values()] });
    }
  }

  return schemas;
}

function collectPolyglotReceiverTypes(ext: string, maskedText: string): Map<string, string> {
  const map = new Map<string, string>();
  if (ext === ".py") {
    for (const m of maskedText.matchAll(/\b([a-z_][A-Za-z0-9_]*)\s*:\s*(?:Optional\[)?([A-Z][A-Za-z0-9_]*)/g)) {
      map.set(m[1]!, m[2]!);
    }
    for (const m of maskedText.matchAll(/\b([a-z_][A-Za-z0-9_]*)\s*=\s*([A-Z][A-Za-z0-9_]*)\s*\(/g)) {
      if (!map.has(m[1]!)) map.set(m[1]!, m[2]!);
    }
  } else if (ext === ".rs") {
    for (const m of maskedText.matchAll(/\b([a-z_][A-Za-z0-9_]*)\s*:\s*(?:&(?:mut\s+)?)?(?:Option<)?([A-Z][A-Za-z0-9_]*)/g)) {
      map.set(m[1]!, m[2]!);
    }
    for (const m of maskedText.matchAll(/\blet\s+(?:mut\s+)?([a-z_][A-Za-z0-9_]*)\s*=\s*([A-Z][A-Za-z0-9_]*)\s*\{/g)) {
      if (!map.has(m[1]!)) map.set(m[1]!, m[2]!);
    }
  } else if (ext === ".go") {
    for (const m of maskedText.matchAll(/\b([a-z_][A-Za-z0-9_]*)\s+\*?([A-Z][A-Za-z0-9_]*)\b/g)) {
      map.set(m[1]!, m[2]!);
    }
    for (const m of maskedText.matchAll(/\b([a-z_][A-Za-z0-9_]*)\s*:=\s*&?([A-Z][A-Za-z0-9_]*)\s*\{/g)) {
      if (!map.has(m[1]!)) map.set(m[1]!, m[2]!);
    }
  }
  return map;
}

const POLYGLOT_DIAGNOSTIC_SINK_RE = /\b(?:console|log|logger|logging)\.[A-Za-z_]\w*\s*\(|\b(?:print|pprint)\s*\(|\bfmt\.(?:Errorf|Print\w*|Sprintf)\s*\(|\blog\.(?:Print\w*|Fatal\w*|Panic\w*)\s*\(|\b(?:panic|eprintln|println|debug|info|warn|error|trace)!\s*\(|\b(?:tracing|log)::(?:debug|info|warn|error|trace)!\s*\(|\braise\s+[A-Za-z_][\w.]*Error\s*\(|\bwarnings\.warn\s*\(/;

function isPolyglotDiagnosticSink(maskedLines: readonly string[], lineIdx: number): boolean {
  const cur = maskedLines[lineIdx] ?? "";
  if (POLYGLOT_DIAGNOSTIC_SINK_RE.test(cur)) return true;
  // Check up to 3 preceding lines if inside an unclosed multi-line logging/error call
  let balance = 0;
  for (let i = lineIdx - 1; i >= Math.max(0, lineIdx - 3); i--) {
    const prev = maskedLines[i] ?? "";
    for (const ch of prev) {
      if (ch === "(") balance++;
      else if (ch === ")") balance--;
    }
    if (balance > 0 && POLYGLOT_DIAGNOSTIC_SINK_RE.test(prev)) return true;
  }
  return false;
}

const POLYGLOT_DECL_LINE_RE = /^\s*(?:class|def|async\s+def|struct|pub\s+struct|enum|trait|impl|type|interface|import|from|use|package)\b/;

function isPolyglotCommutativeSelfSwap(maskedLine: string, recv: string, field: string, sib: string): boolean {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const a = `${esc(recv)}\\.${esc(field)}`;
  const b = `${esc(recv)}\\.${esc(sib)}`;
  const commOps = `(?:\\+|\\*|==|!=|&&|\\|\\||\\band\\b|\\bor\\b|&|\\||\\^)`;
  const reAB = new RegExp(`\\b${a}\\s*${commOps}\\s*${b}\\b`);
  const reBA = new RegExp(`\\b${b}\\s*${commOps}\\s*${a}\\b`);
  return reAB.test(maskedLine) || reBA.test(maskedLine);
}

export async function synthesizePolyglotTwinMutants(params: {
  root: string;
  relPath: string;
  absPath: string;
  sourceText: string;
  modifiedLines: ReadonlySet<number>;
  baseOverrides?: Record<string, string | null>;
  signal?: AbortSignal;
}): Promise<TwinMutantCandidate[]> {
  const ext = extname(params.relPath).toLowerCase();
  const isStaticLang = STATIC_TYPE_EXTS.has(ext);
  const masked = blankOutStringsAndComments(params.sourceText, ext);
  const rawLines = params.sourceText.split("\n");
  const maskedLines = masked.split("\n");

  const schemas = new Map<string, TypeSchema>();
  const addSchemas = (list: TypeSchema[]) => {
    for (const s of list) {
      if (!schemas.has(s.name)) schemas.set(s.name, s);
    }
  };

  // 1. Current file schemas via pi-nav native AST outline
  const ownBlocks = await fetchPiNavOutlineBlocks(params.root, params.relPath, params.signal);
  addSchemas(parsePolyglotSchemasFromOutline(ext, params.sourceText, ownBlocks));

  // 2. Imported local files via pi-nav import resolution + pi-nav AST outline
  const importedPaths = await resolveLocalImportedPaths(params.root, params.relPath, params.signal);
  const checkedPaths = new Set<string>([params.relPath, ...importedPaths]);
  for (const impRel of importedPaths) {
    const impText = readSafeFile(resolve(params.root, impRel), params.baseOverrides, impRel);
    if (!impText) continue;
    const impBlocks = await fetchPiNavOutlineBlocks(params.root, impRel, params.signal);
    addSchemas(parsePolyglotSchemasFromOutline(extname(impRel).toLowerCase(), impText, impBlocks));
  }

  // 3. Same-directory sibling files (same Go package / sibling Python models.py)
  try {
    const parentDir = dirname(params.absPath);
    if (existsSync(parentDir)) {
      const siblings = readdirSync(parentDir)
        .filter(name => extname(name).toLowerCase() === ext && !name.startsWith("test_") && !name.endsWith("_test.go") && !name.endsWith("_test.py"))
        .slice(0, 6);
      for (const sibName of siblings) {
        const sibAbs = join(parentDir, sibName);
        const sibRel = relative(params.root, sibAbs).replace(/\\/g, "/");
        if (!sibRel || sibRel.startsWith("..") || checkedPaths.has(sibRel)) continue;
        checkedPaths.add(sibRel);
        const sibText = readSafeFile(sibAbs, params.baseOverrides, sibRel);
        if (!sibText) continue;
        const sibBlocks = await fetchPiNavOutlineBlocks(params.root, sibRel, params.signal);
        addSchemas(parsePolyglotSchemasFromOutline(ext, sibText, sibBlocks));
      }
    }
  } catch {}

  const receiverTypes = collectPolyglotReceiverTypes(ext, masked);

  // Collect observed `recv.field` accesses across the file for dynamic-language fallback
  const observedByRecv = new Map<string, Set<string>>();
  for (const mLine of maskedLines) {
    for (const m of mLine.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)\b(?!\s*(?:\(|::))/g)) {
      const recv = m[1]!;
      const field = m[2]!;
      let set = observedByRecv.get(recv);
      if (!set) { set = new Set(); observedByRecv.set(recv, set); }
      set.add(field);
    }
  }

  const classBlocks = ownBlocks.filter(b => b.kind === "class" || b.kind === "struct");
  const findEnclosingClass = (lineNo: number): string | undefined => {
    for (const cb of classBlocks) {
      if (lineNo >= cb.start && lineNo <= cb.end) {
        return extractClassNameFromOutlineLabel(cb.label);
      }
    }
    return undefined;
  };

  const candidates: TwinMutantCandidate[] = [];
  const seenKeys = new Set<string>();
  const MEMBER_RE = /\b([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)\b/g;

  for (const lineNo of params.modifiedLines) {
    if (params.signal?.aborted) break;
    const idx = lineNo - 1;
    const rawLine = rawLines[idx];
    const maskedLine = maskedLines[idx];
    if (!rawLine || !maskedLine) continue;
    if (POLYGLOT_DECL_LINE_RE.test(maskedLine)) continue;
    if (isPolyglotDiagnosticSink(maskedLines, idx)) continue;

    MEMBER_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = MEMBER_RE.exec(maskedLine)) !== null) {
      const recv = m[1]!;
      const field = m[2]!;
      const matchStart = m.index;
      const fieldStart = matchStart + recv.length + 1;
      const fieldEnd = fieldStart + field.length;
      const after = maskedLine.slice(fieldEnd);
      // Skip method calls (`recv.field(` or Rust `recv.field::<`)
      if (/^\s*(?:\(|::<)/.test(after)) continue;
      // Skip assignment LHS (`recv.field = ...`, `recv.field += ...`, `recv.field := ...`, excluding `==`)
      if (/^\s*(?:[+\-*/%&|^]?=(?!=)|:=)/.test(after)) continue;
      // Skip chained package/module imports or numeric floats
      if (/^\d/.test(recv)) continue;

      let schema: TypeSchema | undefined;
      if (recv === "self") {
        const cls = findEnclosingClass(lineNo);
        if (cls) schema = schemas.get(cls);
      } else {
        schema = matchSchemaByNameOrField(recv, field, receiverTypes, schemas);
      }

      let fieldDecl: FieldDecl | undefined;
      let pool: FieldDecl[] = [];
      let hasDeclaredStruct = false;

      if (schema) {
        hasDeclaredStruct = true;
        fieldDecl = schema.fields.find(f => f.name === field) ?? { name: field };
        pool = schema.fields;
      } else if (!isStaticLang) {
        const obs = observedByRecv.get(recv);
        if (obs && obs.size >= 2) {
          fieldDecl = { name: field };
          pool = [...obs].map(n => ({ name: n }));
        }
      }

      if (!fieldDecl || pool.length < 2) continue;

      const scored: Array<{ sib: string; score: number }> = [];
      for (const sib of pool) {
        if (sib.name === field) continue;
        if (isPolyglotCommutativeSelfSwap(maskedLine, recv, field, sib.name)) continue;
        const score = scoreSiblingCandidate(fieldDecl, sib, pool.length, isStaticLang, hasDeclaredStruct);
        if (score > 0) scored.push({ sib: sib.name, score });
      }
      scored.sort((a, b) => b.score - a.score || a.sib.localeCompare(b.sib));

      for (const best of scored.slice(0, 2)) {
        const dedupKey = `${lineNo}:${recv}.${field}->${best.sib}`;
        if (seenKeys.has(dedupKey)) continue;
        const newLine = rawLine.slice(0, fieldStart) + best.sib + rawLine.slice(fieldEnd);
        if (newLine === rawLine) continue;
        const nextLines = [...rawLines];
        nextLines[idx] = newLine;
        const mutatedContent = nextLines.join("\n");
        const gate = await validateLandedSyntax({
          path: params.absPath,
          before: params.sourceText,
          after: mutatedContent,
          signal: params.signal,
          mode: "gate",
        }).catch(() => undefined);
        if (gate?.status === "worsened") continue;
        seenKeys.add(dedupKey);
        candidates.push({
          file: params.relPath,
          line: lineNo,
          priority: 95,
          score: best.score,
          original: rawLine.trim(),
          mutated: newLine.trim(),
          mutatedContent,
          twinFrom: `${recv}.${field}`,
          twinTo: `${recv}.${best.sib}`,
          mutatedField: best.sib,
        });
      }
    }
  }

  return candidates;
}

// ---------------------------------------------------------------------------
// Stillborn (Compile / Typecheck / Syntax Error) Execution Classifier
// ---------------------------------------------------------------------------

/**
 * Returns true when a non-zero test execution failed due to compile, type-check,
 * syntax, or missing-attribute errors rather than a real test assertion kill.
 * Such mutants MUST be classified as `stillborn`, NEVER `killed` or `survived`.
 */
export function isStillbornExecutionOutput(output: string, mutatedField?: string): boolean {
  if (!output) return false;
  // TypeScript compiler / typecheck diagnostics
  if (/\berror TS\d{4}:/.test(output) || /\bTSError\b/.test(output)) return true;
  // Rust compiler errors
  if (/^error\[E\d{4}\]:/m.test(output) || /\bcould not compile\s+`/i.test(output)) return true;
  // Go compiler / build errors
  if (/\[build failed\]/.test(output) || /\bcannot use .+ as .+ value\b/.test(output) || /\bundefined:\s+[A-Za-z_]/.test(output)) return true;
  // Syntax errors across JS/TS/Python/Ruby
  if (/\b(?:SyntaxError|IndentationError|TabError)(?:\s*\[[^\]]+\])?:/.test(output)) return true;
  // Missing attribute on the exact mutated field in Python
  if (mutatedField) {
    const escaped = mutatedField.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`AttributeError:[^\\n]*has no attribute ['"]${escaped}['"]`).test(output)) {
      return true;
    }
  }
  return false;
}
