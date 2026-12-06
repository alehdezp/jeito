// Unified AST-Driven Signature Cascade (`computeSignatureCascade`):
// Single authoritative owner replacing regex `didEditTouchExportedDeclaration` + duplicate
// `computePostEditImpactHint` + separate warm-LSP `[1-Hop Break]` loop in `patch-apply.ts`.
//
// Performance & Signal Guarantees:
// - Body-only edits: `0ms` graph/LSP cascade, `0` lines emitted.
// - Additive optional (`?:` / defaulted) params/props or brand-new exports: 1-line non-breaking summary.
// - Breaking signature/prop/type/enum/struct/class edits: merges `seam_audit(overrides)` +
//   barrel-aliased `graphCallers` + warm LSP diagnostics by `(canonicalPath, line)`,
//   seeds `SnapshotStore` for up to `6` prod callers (`±2L`), and emits ONE deduplicated
//   `[1-Hop Break · path:line#HASH]` packet.

import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { extname, isAbsolute, relative, resolve } from "node:path";
import type * as TypeScriptModule from "typescript";

import { isTestLikePath } from "./edges-footer.ts";
import { graphCallers } from "./graph-primitives.ts";
import type { LspDiagnostic } from "./lsp-client.ts";
import { canonicalExistingPath, displayPath } from "./path-resolve.ts";
import { graphQueryWithPiNav } from "./pi-nav-native.ts";
import { detectProjectRoot } from "./project-root.ts";
import { getSessionSeenLedger } from "./session-seen-ledger.ts";
import { computeDigest, snapshots } from "./snapshot-store.ts";
import { normalizeToLF, splitLogicalLines, stripBom } from "./text-normalize.ts";

const requireTs = createRequire(import.meta.url);
let cachedTs: typeof TypeScriptModule | null | undefined;
function getTs(): typeof TypeScriptModule | null {
  if (cachedTs !== undefined) return cachedTs;
  try {
    cachedTs = requireTs("typescript") as typeof TypeScriptModule;
  } catch {
    cachedTs = null;
  }
  return cachedTs;
}

const JS_TS_EXTS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

export interface ExtractedParam {
  name: string;
  optional: boolean;
  typeTokens: string;
  rest?: boolean;
  isIdentifier?: boolean;
}

export interface ExtractedMember {
  name: string;
  optional: boolean;
  signatureTokens: string;
}

export interface ExportedDeclSignature {
  name: string;
  kind: "function" | "interface" | "type" | "class" | "enum" | "struct" | "reexport";
  params?: ExtractedParam[];
  returnTokens?: string;
  members?: Map<string, ExtractedMember>;
  headerTokens: string;
  isReexport?: boolean;
}

export type SignatureDeltaKind = "none" | "additive_optional" | "breaking";

export interface SignatureDelta {
  kind: SignatureDeltaKind;
  breakingSymbols: string[];
  additiveNotes: string[];
  breakingNotes: string[];
}

function normalizeTriviaTokens(raw: string): string {
  return raw
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/[^\n]*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function scriptKindForExt(ts: typeof TypeScriptModule, ext: string): TypeScriptModule.ScriptKind {
  switch (ext) {
    case ".tsx": return ts.ScriptKind.TSX;
    case ".jsx": return ts.ScriptKind.JSX;
    case ".js":
    case ".mjs":
    case ".cjs": return ts.ScriptKind.JS;
    default: return ts.ScriptKind.TS;
  }
}

function hasExportModifier(ts: typeof TypeScriptModule, node: TypeScriptModule.Node): boolean {
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  if (!mods) return false;
  return mods.some(m => m.kind === ts.SyntaxKind.ExportKeyword);
}

function extractTsParams(
  ts: typeof TypeScriptModule,
  sf: TypeScriptModule.SourceFile,
  params: readonly TypeScriptModule.ParameterDeclaration[],
): ExtractedParam[] {
  return params.map((p, idx) => {
    const name = p.name.getText(sf).trim() || `arg${idx}`;
    const optional = Boolean(p.questionToken || p.initializer || p.dotDotDotToken);
    const typeTokens = p.type ? normalizeTriviaTokens(p.type.getText(sf)) : "";
    const rest = Boolean(p.dotDotDotToken);
    const isIdentifier = ts.isIdentifier(p.name);
    return { name, optional, typeTokens, rest, isIdentifier };
  });
}

function formatCanonicalTsParam(p: ExtractedParam): string {
  const prefix = p.rest ? "..." : "";
  const opt = p.optional && !p.rest ? "?" : "";
  // Positional identifier param names do not affect call-site contracts;
  // untyped destructured params (`{ a, b }`) still encode their key shape.
  const namePart = p.isIdentifier === false && !p.typeTokens ? p.name : "";
  return `${prefix}${namePart}${opt}:${p.typeTokens}`;
}

function extractTsTypeMembers(
  ts: typeof TypeScriptModule,
  sf: TypeScriptModule.SourceFile,
  members: readonly TypeScriptModule.TypeElement[],
): Map<string, ExtractedMember> {
  const map = new Map<string, ExtractedMember>();
  for (const m of members) {
    if (ts.isPropertySignature(m)) {
      const mname = m.name ? normalizeTriviaTokens(m.name.getText(sf)) : "";
      if (!mname) continue;
      const optional = Boolean(m.questionToken);
      const sig = normalizeTriviaTokens(m.getText(sf));
      map.set(mname, { name: mname, optional, signatureTokens: sig });
    } else if (ts.isMethodSignature(m)) {
      const mname = m.name ? normalizeTriviaTokens(m.name.getText(sf)) : "";
      if (!mname) continue;
      const optional = Boolean(m.questionToken);
      const typeParams = m.typeParameters?.map(tp => normalizeTriviaTokens(tp.getText(sf))).join(",") ?? "";
      const ps = extractTsParams(ts, sf, m.parameters);
      const ret = m.type ? normalizeTriviaTokens(m.type.getText(sf)) : "";
      const sig = `${mname}${optional ? "?" : ""}<${typeParams}>(${ps.map(formatCanonicalTsParam).join(",")}):${ret}`;
      map.set(mname, { name: mname, optional, signatureTokens: sig });
    } else if (ts.isIndexSignatureDeclaration(m) || ts.isCallSignatureDeclaration(m)) {
      const sig = normalizeTriviaTokens(m.getText(sf));
      map.set(sig, { name: sig, optional: false, signatureTokens: sig });
    }
  }
  return map;
}

function extractTsExportedSignatures(filePath: string, sourceText: string): Map<string, ExportedDeclSignature> {
  const out = new Map<string, ExportedDeclSignature>();
  const ts = getTs();
  if (!ts) return out;
  const ext = extname(filePath).toLowerCase();
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, scriptKindForExt(ts, ext));

  for (const stmt of sf.statements) {
    if (ts.isExportDeclaration(stmt)) {
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        const modSpec = stmt.moduleSpecifier ? normalizeTriviaTokens(stmt.moduleSpecifier.getText(sf)) : "";
        for (const spec of stmt.exportClause.elements) {
          const exportedName = spec.name.text;
          const origName = spec.propertyName?.text ?? exportedName;
          const isTypeOnly = Boolean(stmt.isTypeOnly || spec.isTypeOnly);
          out.set(exportedName, {
            name: exportedName,
            kind: isTypeOnly ? "type" : "reexport",
            isReexport: true,
            headerTokens: `reexport:${isTypeOnly ? "type:" : ""}${modSpec}:${origName}`,
          });
        }
      }
      continue;
    }
    if (!hasExportModifier(ts, stmt)) continue;

    if (ts.isFunctionDeclaration(stmt)) {
      const name = stmt.name?.text ?? "default";
      const params = extractTsParams(ts, sf, stmt.parameters);
      const typeParams = stmt.typeParameters?.map(tp => normalizeTriviaTokens(tp.getText(sf))).join(",") ?? "";
      const ret = stmt.type ? normalizeTriviaTokens(stmt.type.getText(sf)) : "";
      const paramStr = params.map(formatCanonicalTsParam).join(",");
      out.set(name, {
        name,
        kind: "function",
        params,
        returnTokens: ret,
        headerTokens: `fn<${typeParams}>(${paramStr}):${ret}`,
      });
    } else if (ts.isInterfaceDeclaration(stmt)) {
      const name = stmt.name.text;
      const heritage = stmt.heritageClauses?.map(h => normalizeTriviaTokens(h.getText(sf))).join(" ") ?? "";
      const typeParams = stmt.typeParameters?.map(tp => normalizeTriviaTokens(tp.getText(sf))).join(",") ?? "";
      const members = extractTsTypeMembers(ts, sf, stmt.members);
      const memberStr = [...members.values()].map(m => m.signatureTokens).sort().join(";");
      out.set(name, {
        name,
        kind: "interface",
        members,
        headerTokens: `interface<${typeParams}>${heritage}{${memberStr}}`,
      });
    } else if (ts.isTypeAliasDeclaration(stmt)) {
      const name = stmt.name.text;
      const typeParams = stmt.typeParameters?.map(tp => normalizeTriviaTokens(tp.getText(sf))).join(",") ?? "";
      if (ts.isTypeLiteralNode(stmt.type)) {
        const members = extractTsTypeMembers(ts, sf, stmt.type.members);
        const memberStr = [...members.values()].map(m => m.signatureTokens).sort().join(";");
        out.set(name, {
          name,
          kind: "type",
          members,
          headerTokens: `type<${typeParams}>{${memberStr}}`,
        });
      } else {
        out.set(name, {
          name,
          kind: "type",
          headerTokens: `type<${typeParams}>=${normalizeTriviaTokens(stmt.type.getText(sf))}`,
        });
      }
    } else if (ts.isEnumDeclaration(stmt)) {
      const name = stmt.name.text;
      const members = new Map<string, ExtractedMember>();
      for (const m of stmt.members) {
        const mname = normalizeTriviaTokens(m.name.getText(sf));
        const init = m.initializer ? normalizeTriviaTokens(m.initializer.getText(sf)) : "";
        members.set(mname, { name: mname, optional: false, signatureTokens: `${mname}=${init}` });
      }
      const memberStr = [...members.values()].map(m => m.signatureTokens).join(",");
      out.set(name, {
        name,
        kind: "enum",
        members,
        headerTokens: `enum{${memberStr}}`,
      });
    } else if (ts.isClassDeclaration(stmt)) {
      const name = stmt.name?.text ?? "default";
      const heritage = stmt.heritageClauses?.map(h => normalizeTriviaTokens(h.getText(sf))).join(" ") ?? "";
      const members = new Map<string, ExtractedMember>();
      for (const m of stmt.members) {
        const mods = ts.canHaveModifiers(m) ? ts.getModifiers(m) : undefined;
        const isPrivate = mods?.some(mod => mod.kind === ts.SyntaxKind.PrivateKeyword);
        if (isPrivate) continue;
        if (ts.isConstructorDeclaration(m)) {
          const ps = extractTsParams(ts, sf, m.parameters);
          const sig = `constructor(${ps.map(formatCanonicalTsParam).join(",")})`;
          members.set("constructor", { name: "constructor", optional: false, signatureTokens: sig });
        } else if (ts.isMethodDeclaration(m) && m.name) {
          const mname = normalizeTriviaTokens(m.name.getText(sf));
          if (mname.startsWith("#")) continue;
          const ps = extractTsParams(ts, sf, m.parameters);
          const ret = m.type ? normalizeTriviaTokens(m.type.getText(sf)) : "";
          const sig = `${mname}(${ps.map(formatCanonicalTsParam).join(",")}):${ret}`;
          members.set(mname, { name: mname, optional: Boolean(m.questionToken), signatureTokens: sig });
        } else if (ts.isPropertyDeclaration(m) && m.name) {
          const mname = normalizeTriviaTokens(m.name.getText(sf));
          if (mname.startsWith("#")) continue;
          const ty = m.type ? normalizeTriviaTokens(m.type.getText(sf)) : "";
          members.set(mname, {
            name: mname,
            optional: Boolean(m.questionToken),
            signatureTokens: `${mname}${m.questionToken ? "?" : ""}:${ty}`,
          });
        }
      }
      const memberStr = [...members.values()].map(m => m.signatureTokens).sort().join(";");
      out.set(name, {
        name,
        kind: "class",
        members,
        headerTokens: `class:${heritage}{${memberStr}}`,
      });
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name)) continue;
        const name = decl.name.text;
        const init = decl.initializer;
        if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
          const params = extractTsParams(ts, sf, init.parameters);
          const ret = init.type ? normalizeTriviaTokens(init.type.getText(sf)) : "";
          const paramStr = params.map(formatCanonicalTsParam).join(",");
          out.set(name, {
            name,
            kind: "function",
            params,
            returnTokens: ret,
            headerTokens: `fn(${paramStr}):${ret}`,
          });
        } else if (decl.type) {
          const ty = normalizeTriviaTokens(decl.type.getText(sf));
          out.set(name, {
            name,
            kind: "type",
            headerTokens: `const:${ty}`,
          });
        }
      }
    }
  }

  return out;
}

function stripPositionalParamNames(sigText: string, lang: "rs" | "go"): string {
  const openIdx = sigText.indexOf("(");
  const closeIdx = sigText.indexOf(")", openIdx + 1);
  if (openIdx < 0 || closeIdx < 0) return sigText;
  const inner = sigText.slice(openIdx + 1, closeIdx).trim();
  if (!inner) return sigText;
  const parts = inner.split(",").map(raw => {
    const p = raw.trim();
    if (!p) return "";
    if (lang === "rs") {
      if (/^(?:&(?:'[A-Za-z_][A-Za-z0-9_]*\s+)?(?:mut\s+)?)?self\b/.test(p)) return p;
      const colon = p.indexOf(":");
      if (colon > 0 && /^(?:mut\s+)?[A-Za-z_][A-Za-z0-9_]*$/.test(p.slice(0, colon).trim())) {
        return `:${p.slice(colon + 1).trim()}`;
      }
      return p;
    }
    // Go: `name type` or `name ...type` -> keep type only (preserves `...` rest marker)
    const goMatch = /^[A-Za-z_][A-Za-z0-9_]*\s+(\.\.\.)?(.+)$/.exec(p);
    if (goMatch) return `${goMatch[1] ?? ""}${goMatch[2]!.trim()}`;
    return p;
  });
  return `${sigText.slice(0, openIdx + 1)}${parts.join(",")}${sigText.slice(closeIdx)}`;
}

function extractNonTsExportedSignatures(filePath: string, sourceText: string): Map<string, ExportedDeclSignature> {
  const out = new Map<string, ExportedDeclSignature>();
  const ext = extname(filePath).toLowerCase();
  const lines = sourceText.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (ext === ".rs") {
      const m = /^\s*pub(?:\([^)]*\))?\s+(?:async\s+)?(?:unsafe\s+)?(fn|struct|enum|trait|type)\s+([A-Za-z_][A-Za-z0-9_]*)(.*)$/.exec(line);
      if (m) {
        const kindRaw = m[1]!;
        const name = m[2]!;
        let rest = normalizeTriviaTokens((m[3] ?? "").split("{")[0] ?? "");
        if (kindRaw === "fn") {
          rest = stripPositionalParamNames(rest, "rs");
        }
        const kind = kindRaw === "fn" ? "function" : kindRaw === "enum" ? "enum" : kindRaw === "type" ? "type" : "struct";
        out.set(name, { name, kind, headerTokens: `${kindRaw} ${name}${rest}` });
      }
    } else if (ext === ".go") {
      const mf = /^func\s+(?:\(([^)]+)\)\s+)?([A-Z][A-Za-z0-9_]*)\s*(\([^)]*\)[^{]*)/.exec(line);
      if (mf) {
        const name = mf[1] ? `${normalizeTriviaTokens(mf[1])}.${mf[2]!}` : mf[2]!;
        const sigRest = stripPositionalParamNames(normalizeTriviaTokens(mf[3] ?? ""), "go");
        out.set(name, { name, kind: "function", headerTokens: `func ${name}${sigRest}` });
      } else {
        const mt = /^type\s+([A-Z][A-Za-z0-9_]*)\s+(struct|interface)\b/.exec(line);
        if (mt) {
          const name = mt[1]!;
          const kind = mt[2] === "interface" ? "interface" : "struct";
          // Capture field/method header lines until closing `}`
          const block: string[] = [];
          for (let j = i; j < Math.min(lines.length, i + 40); j++) {
            block.push(normalizeTriviaTokens(lines[j]!));
            if (lines[j]!.trim() === "}") break;
          }
          out.set(name, { name, kind, headerTokens: block.join(";") });
        }
      }
    } else if (ext === ".py" || ext === ".pyi") {
      const mp = /^(?:async\s+)?(def|class)\s+([A-Za-z][A-Za-z0-9_]*)(.*)$/.exec(line);
      if (mp && !mp[2]!.startsWith("_")) {
        const kind = mp[1] === "class" ? "class" : "function";
        const name = mp[2]!;
        out.set(name, { name, kind, headerTokens: `${mp[1]} ${name}${normalizeTriviaTokens(mp[3] ?? "")}` });
      }
    }
  }
  return out;
}

export function diffExportedSignatures(
  filePath: string,
  beforeText: string,
  afterText: string,
): SignatureDelta {
  if (beforeText === afterText) {
    return { kind: "none", breakingSymbols: [], additiveNotes: [], breakingNotes: [] };
  }
  const ext = extname(filePath).toLowerCase();
  const extract = JS_TS_EXTS.has(ext) ? extractTsExportedSignatures : extractNonTsExportedSignatures;
  const before = extract(filePath, beforeText);
  const after = extract(filePath, afterText);

  const breakingSymbols: string[] = [];
  const additiveNotes: string[] = [];
  const breakingNotes: string[] = [];

  for (const [name, bDecl] of before.entries()) {
    const aDecl = after.get(name);
    if (!aDecl) {
      breakingSymbols.push(name);
      breakingNotes.push(`removed export ${name}`);
      continue;
    }
    // Re-exporting a moved declaration (`export { A } from "..."` or `export type { A } from "..."`)
    // preserves the exported surface name without removing the export.
    if (aDecl.isReexport || bDecl.isReexport) continue;
    if (bDecl.headerTokens === aDecl.headerTokens) continue;
    if (bDecl.kind !== aDecl.kind) {
      breakingSymbols.push(name);
      breakingNotes.push(`changed kind of ${name} (${bDecl.kind} → ${aDecl.kind})`);
      continue;
    }

    // Check function parameter delta: strictly trailing optional params are non-breaking!
    if (bDecl.kind === "function" && bDecl.params && aDecl.params) {
      const retSame = (bDecl.returnTokens ?? "") === (aDecl.returnTokens ?? "");
      let prefixCompatible = retSame && aDecl.params.length >= bDecl.params.length;
      if (prefixCompatible) {
        for (let i = 0; i < bDecl.params.length; i++) {
          const bp = bDecl.params[i]!;
          const ap = aDecl.params[i]!;
          if (bp.typeTokens !== ap.typeTokens) { prefixCompatible = false; break; }
          if (Boolean(bp.rest) !== Boolean(ap.rest)) { prefixCompatible = false; break; }
          if (bp.isIdentifier === false && !bp.typeTokens && bp.name !== ap.name) { prefixCompatible = false; break; }
          if (bp.optional && !ap.optional) { prefixCompatible = false; break; }
        }
      }
      if (prefixCompatible) {
        const added = aDecl.params.slice(bDecl.params.length);
        if (added.length > 0 && added.every(p => p.optional)) {
          additiveNotes.push(`+optional param ${added.map(p => `${p.name}?`).join(", ")} on ${name}`);
          continue;
        }
        // Existing required param became optional -> non-breaking relaxation
        if (added.length === 0) {
          const relaxed = bDecl.params
            .filter((bp, i) => !bp.optional && aDecl.params![i]?.optional)
            .map(bp => `${bp.name}?`);
          if (relaxed.length > 0) {
            additiveNotes.push(`relaxed ${relaxed.join(", ")} to optional on ${name}`);
            continue;
          }
        }
      }
      breakingSymbols.push(name);
      breakingNotes.push(`signature changed on ${name}`);
      continue;
    }

    // Check interface / type literal / class member delta: strictly added optional `?:` members are non-breaking!
    if (bDecl.members && aDecl.members) {
      let onlyAdditiveOptional = true;
      for (const [mname, bm] of bDecl.members.entries()) {
        const am = aDecl.members.get(mname);
        if (!am) { onlyAdditiveOptional = false; break; }
        if (bm.signatureTokens !== am.signatureTokens) {
          // Relaxing required -> optional on same type is compatible; anything else is breaking
          const bmRelaxed = !bm.optional && am.optional && bm.signatureTokens.replace(mname, `${mname}?`) === am.signatureTokens;
          if (!bmRelaxed) { onlyAdditiveOptional = false; break; }
        }
      }
      const addedOptional: string[] = [];
      if (onlyAdditiveOptional) {
        for (const [mname, am] of aDecl.members.entries()) {
          if (!bDecl.members.has(mname)) {
            if (am.optional) addedOptional.push(`${mname}?`);
            else { onlyAdditiveOptional = false; break; }
          }
        }
      }
      if (onlyAdditiveOptional && addedOptional.length > 0) {
        additiveNotes.push(`+optional prop ${addedOptional.join(", ")} on ${name}`);
        continue;
      }
      breakingSymbols.push(name);
      breakingNotes.push(`contract changed on ${name}`);
      continue;
    }

    breakingSymbols.push(name);
    breakingNotes.push(`signature changed on ${name}`);
  }

  if (breakingSymbols.length > 0) {
    return { kind: "breaking", breakingSymbols, additiveNotes, breakingNotes };
  }
  if (additiveNotes.length > 0) {
    return { kind: "additive_optional", breakingSymbols: [], additiveNotes, breakingNotes: [] };
  }
  return { kind: "none", breakingSymbols: [], additiveNotes: [], breakingNotes: [] };
}

export interface WarmLspConsumerError {
  canonicalPath: string;
  displayPath: string;
  line: number;
  column: number;
  code?: string | number;
  message: string;
}

export interface SignatureCascadeResult {
  delta: SignatureDelta;
  packetText?: string;
  seededCallers: number;
  elapsedMs: number;
}

/**
 * Single deduplicated post-edit signature cascade owner:
 * - `0ms` / `0` lines on body-only edits
 * - 1-line summary on additive optional `?:` params/props
 * - On breaking signature/prop/type edits: queries `seam_audit(overrides)` + `graphCallers`
 *   (barrel-aliased callers) + merges any warm LSP importer errors by `(canonicalPath, line)`,
 *   seeds `SnapshotStore` (`<=6` prod callers, `±2L`), and emits ONE clean `[1-Hop Break · path:line#HASH]` packet.
 */
export async function computeSignatureCascade(params: {
  cwd: string;
  absolutePath: string;
  canonicalPath: string;
  display: string;
  beforeText: string;
  afterText: string;
  warmLspErrors?: readonly WarmLspConsumerError[];
  batchEditedPaths?: ReadonlySet<string>;
  signal?: AbortSignal;
  deadlineMs?: number;
  sessionId?: string;
}): Promise<SignatureCascadeResult> {
  const started = performance.now();
  const delta = diffExportedSignatures(params.absolutePath, params.beforeText, params.afterText);

  const lspErrors = params.warmLspErrors ?? [];

  // Fast path: body-only edit with zero warm-LSP importer breaks -> 0ms & 0 lines!
  if (delta.kind === "none" && lspErrors.length === 0) {
    return { delta, seededCallers: 0, elapsedMs: Number((performance.now() - started).toFixed(2)) };
  }

  // Non-breaking additive optional param/prop with zero warm-LSP importer breaks -> 1 crisp line!
  if (delta.kind === "additive_optional" && lspErrors.length === 0) {
    return {
      delta,
      packetText: `  [Signature: ${delta.additiveNotes.slice(0, 3).join("; ")} (non-breaking)]`,
      seededCallers: 0,
      elapsedMs: Number((performance.now() - started).toFixed(2)),
    };
  }

  // Breaking signature/prop/type edit (or warm LSP already surfaced an importer error):
  const projectRoot = detectProjectRoot(params.canonicalPath).root;
  const canonRoot = (() => { try { return canonicalExistingPath(projectRoot); } catch { return resolve(projectRoot); } })();
  const relEdited = relative(canonRoot, params.canonicalPath).replace(/\\/g, "/");
  const deadlineMs = Math.max(25, Math.min(2000, params.deadlineMs ?? 90));

  type MergedBreak = {
    canonicalPath: string;
    display: string;
    line: number;
    column?: number;
    code?: string | number;
    message: string;
    source: "lsp" | "seam" | "graph";
    symbol?: string;
    isTest: boolean;
  };
  const merged = new Map<string, MergedBreak>();
  let coveredByBatchCount = 0;
  const addBreak = (entry: MergedBreak) => {
    if (entry.canonicalPath === params.canonicalPath) return;
    if (params.batchEditedPaths?.has(entry.canonicalPath)) {
      coveredByBatchCount++;
      return;
    }
    const key = `${entry.canonicalPath}:${entry.line}`;
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, entry);
    } else if (entry.source === "lsp" && existing.source !== "lsp") {
      merged.set(key, entry);
    }
  };

  // 1. Always merge warm LSP diagnostics first (highest precision)
  for (const err of lspErrors) {
    addBreak({
      canonicalPath: err.canonicalPath,
      display: err.displayPath,
      line: Math.max(1, err.line),
      column: err.column,
      code: err.code,
      message: err.message,
      source: "lsp",
      isTest: isTestLikePath(err.displayPath),
    });
  }

  // 2. On breaking AST signature delta, query `seam_audit(overrides)` + barrel-aliased `graphCallers` in parallel
  if (delta.kind === "breaking" && relEdited && !relEdited.startsWith("..") && !params.signal?.aborted) {
    const breakingSyms = delta.breakingSymbols.slice(0, 3);
    const seamPromise = graphQueryWithPiNav<Record<string, any>>({
      root: canonRoot,
      op: "seam_audit",
      changedFiles: [relEdited],
      overrides: { [relEdited]: params.afterText },
      timeoutMs: deadlineMs,
      signal: params.signal,
    }).catch(() => undefined);

    const callerPromises = breakingSyms.map(sym =>
      graphCallers(`${params.display}::${sym}`, {
        cwd: params.cwd,
        limit: 12,
        runtimeOnly: false,
        signal: params.signal,
      }).then(res => ({ sym, res })).catch(() => ({ sym, res: undefined })),
    );

    let timer: NodeJS.Timeout | undefined;
    const settled = await Promise.race([
      Promise.all([seamPromise, Promise.all(callerPromises)]),
      new Promise<null>(res => { timer = setTimeout(() => res(null), deadlineMs + 40); timer.unref?.(); }),
    ]).finally(() => { if (timer) clearTimeout(timer); });

    if (settled) {
      const [seamRes, callerLists] = settled;
      // Extract any importingTouched / caller rows from seam_audit
      if (seamRes && seamRes.ready !== false) {
        const comp = seamRes.compositionAndAuthTouches;
        const importing = Array.isArray(comp?.importingTouched) ? comp.importingTouched : [];
        for (const imp of importing) {
          const fp = String(imp?.path ?? "");
          if (!fp || fp === relEdited) continue;
          const abs = resolve(canonRoot, fp);
          if (!existsSync(abs)) continue;
          const canon = (() => { try { return canonicalExistingPath(abs); } catch { return abs; } })();
          const disp = displayPath(params.cwd, canon);
          addBreak({
            canonicalPath: canon,
            display: disp,
            line: Math.max(1, Number(imp?.line ?? 1)),
            message: `imports changed contract (${delta.breakingNotes[0] ?? breakingSyms.join(", ")})`,
            source: "seam",
            isTest: isTestLikePath(disp),
          });
        }
      }
      // Extract symbol-specific barrel-aliased callers
      for (const { sym, res } of callerLists) {
        if (!res?.ok || !Array.isArray(res.items)) continue;
        for (const item of res.items) {
          const abs = isAbsolute(item.path) ? item.path : resolve(params.cwd, item.path);
          if (!existsSync(abs)) continue;
          const canon = (() => { try { return canonicalExistingPath(abs); } catch { return abs; } })();
          const disp = displayPath(params.cwd, canon);
          addBreak({
            canonicalPath: canon,
            display: disp,
            line: Math.max(1, item.line),
            message: `calls modified ${sym} (${delta.breakingNotes[0] ?? "signature changed"})`,
            source: "graph",
            symbol: sym,
            isTest: isTestLikePath(disp),
          });
        }
      }
    }
  }

  if (merged.size === 0) {
    if (delta.kind === "breaking") {
      const callerSummary = coveredByBatchCount > 0
        ? "all callers updated in batch (0 unedited callers remaining)"
        : "0 external callers found";
      return {
        delta,
        packetText: `  [Signature: ${delta.breakingNotes.slice(0, 3).join("; ")} · ${callerSummary}]`,
        seededCallers: 0,
        elapsedMs: Number((performance.now() - started).toFixed(2)),
      };
    }
    return { delta, seededCallers: 0, elapsedMs: Number((performance.now() - started).toFixed(2)) };
  }

  // Prioritize prod callers (LSP errors first, then graph/seam callers), cap to <= 6 prod callers
  const ordered = [...merged.values()].sort((a, b) =>
    Number(a.isTest) - Number(b.isTest)
    || (a.source === "lsp" ? 0 : a.source === "graph" ? 1 : 2) - (b.source === "lsp" ? 0 : b.source === "graph" ? 1 : 2)
    || a.display.localeCompare(b.display)
    || a.line - b.line,
  );
  const prodBreaks = ordered.filter(b => !b.isTest);
  const selected = (prodBreaks.length > 0 ? prodBreaks : ordered).slice(0, 6);

  // Group by file so each consumer file is read & SnapshotStore-seeded ONCE with ±2L windows!
  const byFile = new Map<string, MergedBreak[]>();
  for (const b of selected) {
    const list = byFile.get(b.canonicalPath) ?? [];
    list.push(b);
    byFile.set(b.canonicalPath, list);
  }

  const blocks: string[] = [];
  let seededCallers = 0;
  const seenLedger = params.sessionId ? getSessionSeenLedger(params.sessionId) : undefined;

  for (const [canon, items] of byFile.entries()) {
    const first = items[0]!;
    let snapTag = "";
    const snippetLines: string[] = [];
    try {
      const st = statSync(canon);
      if (st.isFile() && st.size <= 512 * 1024) {
        const raw = readFileSync(canon, "utf8");
        const normalized = normalizeToLF(stripBom(raw).text);
        const lines = splitLogicalLines(normalized).lines;
        const seenLineSet = new Set<number>();
        for (const it of items.slice(0, 2)) {
          const s = Math.max(1, it.line - 2);
          const e = Math.min(lines.length, it.line + 2);
          for (let ln = s; ln <= e; ln++) seenLineSet.add(ln);
        }
        const seenLines = [...seenLineSet].sort((a, b) => a - b);
        const minLine = seenLines[0];
        const maxLine = seenLines[seenLines.length - 1];
        const alreadySeen =
          seenLedger && minLine !== undefined && maxLine !== undefined
            ? seenLedger.checkNeighbor({
                canonicalPath: canon,
                digest: computeDigest(normalized),
                start: minLine,
                end: maxLine,
              })
            : undefined;
        const snap = snapshots.record(canon, normalized, seenLines);
        snapTag = snap.tag;
        seededCallers++;
        if (alreadySeen?.elide && alreadySeen.pointer) {
          snippetLines.push(`  ↳ ${alreadySeen.pointer}`);
        } else {
          for (const ln of seenLines) {
            snippetLines.push(`  ${ln}:${lines[ln - 1] ?? ""}`);
          }
        }
      }
    } catch {}

    const header = snapTag
      ? `[1-Hop Break · ${first.display}:${first.line}#${snapTag}]`
      : `[1-Hop Break · ${first.display}:${first.line}]`;
    const diagLines = items.slice(0, 2).map(it =>
      it.source === "lsp"
        ? `  ${it.display}:${it.line}:${it.column ?? 1} error${it.code ? ` [${it.code}]` : ""}: ${it.message}`
        : `  ${it.display}:${it.line} (${it.source}): ${it.message}`,
    );
    blocks.push([header, ...diagLines, ...snippetLines].join("\n"));
  }

  const omitted = ordered.length - selected.length;
  if (omitted > 0) {
    blocks.push(`  … (+${omitted} more caller site${omitted === 1 ? "" : "s"} omitted)`);
  }

  return {
    delta,
    packetText: blocks.join("\n"),
    seededCallers,
    elapsedMs: Number((performance.now() - started).toFixed(2)),
  };
}

export function extractNewWarmLspErrors(params: {
  cwd: string;
  importerPaths: readonly string[];
  lspFiles: ReadonlyArray<{
    path: string;
    status: string;
    diagnostics: ReadonlyArray<{ severity?: number; message?: string; range?: unknown; code?: unknown; line?: number; column?: number }>;
  }>;
  beforeDiagsByPath: ReadonlyMap<string, LspDiagnostic[]>;
  canonicalFn: (p: string) => string;
}): WarmLspConsumerError[] {
  const out: WarmLspConsumerError[] = [];
  const diagLine = (d: any): number => {
    const rLine = (d?.range as { start?: { line?: number } } | undefined)?.start?.line;
    if (typeof rLine === "number" && Number.isFinite(rLine)) return rLine + 1;
    if (typeof d?.line === "number" && Number.isFinite(d.line)) return d.line;
    return 1;
  };
  const diagCol = (d: any): number => {
    const rChar = (d?.range as { start?: { character?: number } } | undefined)?.start?.character;
    if (typeof rChar === "number" && Number.isFinite(rChar)) return rChar + 1;
    if (typeof d?.column === "number" && Number.isFinite(d.column)) return d.column;
    return 1;
  };

  for (const impPath of params.importerPaths) {
    const impCanon = params.canonicalFn(impPath);
    const file = params.lspFiles.find(
      result => result.path === impPath || result.path === impCanon || params.canonicalFn(result.path) === impCanon,
    );
    if (!file || (file.status !== "diagnostics" && file.status !== ("ok" as unknown))) continue;
    const beforeKeys = new Set(
      (params.beforeDiagsByPath.get(impPath) ?? params.beforeDiagsByPath.get(impCanon) ?? [])
        .filter(d => d.severity === 1)
        .map(d => `${diagLine(d)}:${d.code ?? ""}:${d.message ?? ""}`),
    );
    const newErrors = file.diagnostics.filter(
      d => (d.severity === 1 || d.severity === undefined) && !beforeKeys.has(`${diagLine(d)}:${d.code ?? ""}:${d.message ?? ""}`),
    );
    if (newErrors.length === 0) continue;
    const disp = displayPath(params.cwd, impPath);
    for (const d of newErrors.slice(0, 2)) {
      out.push({
        canonicalPath: impCanon,
        displayPath: disp,
        line: diagLine(d),
        column: diagCol(d),
        ...(typeof d.code === "string" || typeof d.code === "number" ? { code: d.code } : {}),
        message: d.message ?? "diagnostic",
      });
    }
  }
  return out;
}

/** Return true if an edit result already carries a caller impact/behavioral packet so at most one caller packet emits per edit. */
export function hasExistingCallerPacket(text: string): boolean {
  return text.includes("[1-Hop Break") || text.includes("[Behavioral-shift unseen caller");
}
