// `S1` Proof-Carrying Negatives (`Wave D1+D2`).
// Whenever `refs` reports 0 callers on an existing workspace code file/symbol, runs a `<15ms`
// Planted-Canary Self-Check in memory (0 disk writes):
//   - Synthesizes a virtual caller importing the target via its real relative/barrel module specifier
//   - Verifies both the real caller line matcher (`matchCallerInContent`) AND the active importer/graph
//     resolver actually detect the planted canary
//   - Returns `negativeProof: { verified: true, method: "planted_canary" }` ONLY when uncapped & detected,
//     otherwise downgrades to `[UNPROVEN NEGATIVE · planted canary missed or scan capped]`.

import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, join, posix, relative } from "node:path";

import {
  CODE_EDGE_EXTS,
  extractPrimaryExportedSymbols,
  findGoModuleInfo,
  JS_TS_EXTS,
  matchesDirectImporterHeader,
} from "./edges-footer.ts";
import { matchCallerInContent, type GraphCompleteness } from "./graph-primitives.ts";
import { graphQueryWithPiNav } from "./pi-nav-native.ts";

export const UNPROVEN_NEGATIVE_BADGE = "[UNPROVEN NEGATIVE · planted canary missed or scan capped]";

export interface NegativeProofResult {
  verified: boolean;
  method: "planted_canary";
  reason?: "scan_capped" | "canary_missed" | "unsupported_language" | "non_code_target";
  detail?: string;
  canarySpecifier?: string;
  canaryPath?: string;
  resolverChecked?: "pi_nav_overlay" | "direct_importer_matcher";
  elapsedMs: number;
}

export interface VerifyZeroCallersOptions {
  target: string;
  canonicalPath: string;
  projectRoot: string;
  displayBase?: string;
  symbol?: string;
  capped?: boolean;
  complete?: boolean;
  completeness?: GraphCompleteness;
  signal?: AbortSignal;
  /** Optional probe override for testing canary-missed handling deterministically. */
  probeOverride?: (canary: { path: string; specifier: string; source: string }) => boolean;
}

function normRel(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

function detectBarrelReexportPath(canonicalPath: string, symbol?: string): string | undefined {
  const ext = extname(canonicalPath).toLowerCase();
  if (!JS_TS_EXTS.has(ext)) return undefined;
  const stem = basename(canonicalPath, ext);
  if (stem.toLowerCase() === "index") return undefined;
  const dir = dirname(canonicalPath);
  for (const barrelName of ["index.ts", "index.tsx", "index.mts", "index.js", "index.mjs"]) {
    const barrelPath = join(dir, barrelName);
    if (barrelPath === canonicalPath || !existsSync(barrelPath)) continue;
    try {
      const st = statSync(barrelPath);
      if (!st.isFile() || st.size > 128 * 1024) continue;
      const content = readFileSync(barrelPath, "utf8");
      const mentionsStem = new RegExp(`['"]\\./${stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\.[a-z0-9]+)?['"]`).test(content);
      if (!mentionsStem) continue;
      if (!symbol || new RegExp(`\\b${symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(content) || /\bexport\s+\*\s+from\b/.test(content)) {
        return barrelPath;
      }
    } catch {}
  }
  return undefined;
}

function extractCanaryExportedSymbols(canonicalPath: string): string[] {
  let sample = "";
  try {
    const st = statSync(canonicalPath);
    if (!st.isFile()) return [];
    sample = readFileSync(canonicalPath, "utf8").slice(0, 16_384);
  } catch {
    return [];
  }
  const ext = extname(canonicalPath).toLowerCase();
  const patterns: RegExp[] = [];
  if (JS_TS_EXTS.has(ext)) {
    patterns.push(/^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function\*?|class|interface|type|enum|const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm);
  } else if (ext === ".go") {
    patterns.push(/^\s*func\s+(?:\([^)]+\)\s*)?([A-Z][A-Za-z0-9_]*)/gm);
    patterns.push(/^\s*(?:type|var|const)\s+([A-Z][A-Za-z0-9_]*)\b/gm);
  } else if (ext === ".rs") {
    patterns.push(/^\s*pub(?:\([^)]*\))?\s+(?:async\s+)?(?:unsafe\s+)?(?:fn|struct|enum|trait|type|const|static|mod)\s+([A-Za-z_][A-Za-z0-9_]*)/gm);
  } else if (ext === ".py" || ext === ".pyi") {
    patterns.push(/^\s*(?:async\s+)?(?:def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/gm);
  }

  const symbols: string[] = [];
  const seen = new Set<string>();
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(sample)) !== null && symbols.length < 16) {
      const name = m[1];
      if (!name || name === "_" || (ext === ".py" && name.startsWith("__") && name.endsWith("__"))) continue;
      if (/^(?:default|main|init)$/.test(name)) continue;
      if (seen.has(name)) continue;
      seen.add(name);
      symbols.push(name);
    }
    if (symbols.length >= 16) break;
  }
  if (symbols.length === 0) {
    for (const sym of extractPrimaryExportedSymbols(canonicalPath)) {
      if (sym && !seen.has(sym)) {
        seen.add(sym);
        symbols.push(sym);
      }
    }
  }
  return symbols;
}

function synthesizeCanaryCaller(params: {
  canonicalPath: string;
  projectRoot: string;
  symbol?: string;
  allowBarrel?: boolean;
}): {
  canaryAbsPath: string;
  canaryRelPath: string;
  specifier: string;
  source: string;
  targetSymbols: string[];
  goInfo?: ReturnType<typeof findGoModuleInfo>;
  targetIsGoMethod: boolean;
  usedBarrel: boolean;
  isCrossPackageGo: boolean;
  isRustCrateRoot: boolean;
} | null {
  const { canonicalPath, projectRoot, symbol, allowBarrel = true } = params;
  const ext = extname(canonicalPath).toLowerCase();
  if (!CODE_EDGE_EXTS.has(ext)) return null;

  const dir = dirname(canonicalPath);
  const rawBase = basename(canonicalPath);
  const stem = basename(canonicalPath, ext);
  const exported = extractCanaryExportedSymbols(canonicalPath);
  const primarySym = symbol || exported[0];
  const targetSymbols = symbol ? [symbol] : exported;

  // JS/TS canary (using real relative specifier — or barrel specifier when a sibling index.* re-exports it!)
  if (JS_TS_EXTS.has(ext)) {
    const barrelPath = allowBarrel ? detectBarrelReexportPath(canonicalPath, symbol) : undefined;
    const parentRel = relative(projectRoot, dirname(dir));
    const canUseParentDir = Boolean(barrelPath && dir !== projectRoot && parentRel !== ".." && !parentRel.startsWith(".."));
    const canaryAbsPath = canUseParentDir
      ? join(dirname(dir), `__jeito_canary_caller__${ext}`)
      : join(dir, `__jeito_canary_caller__${ext}`);
    const useBarrel = Boolean(barrelPath && canUseParentDir);
    const canaryRelPath = normRel(relative(projectRoot, canaryAbsPath));
    const specifier = useBarrel
      ? (() => {
        let rel = posix.relative(normRel(dirname(canaryAbsPath)), normRel(barrelPath!));
        if (!rel.startsWith(".")) rel = `./${rel}`;
        return rel;
      })()
      : `./${rawBase}`;

    const safeIdent = primarySym && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(primarySym) ? primarySym : undefined;
    const source = safeIdent
      ? `import { ${safeIdent} } from ${JSON.stringify(specifier)};\nexport function __jeitoCanaryProbe() {\n  return ${safeIdent};\n}\n`
      : `import * as __jeitoCanaryMod from ${JSON.stringify(specifier)};\nexport function __jeitoCanaryProbe() {\n  return __jeitoCanaryMod;\n}\n`;

    return {
      canaryAbsPath,
      canaryRelPath,
      specifier,
      source,
      targetSymbols,
      targetIsGoMethod: false,
      usedBarrel: useBarrel,
      isCrossPackageGo: false,
      isRustCrateRoot: false,
    };
  }

  // Go canary
  if (ext === ".go") {
    const goInfo = findGoModuleInfo(canonicalPath, projectRoot);
    let pkgName = goInfo?.pkgName || basename(dir) || "main";
    let targetIsGoMethod = false;
    try {
      const targetSrc = readFileSync(canonicalPath, "utf8");
      const pkgM = /^\s*package\s+([A-Za-z_][A-Za-z0-9_]*)/m.exec(targetSrc);
      if (pkgM?.[1]) pkgName = pkgM[1];
      if (symbol) {
        targetIsGoMethod = symbol.includes(".")
          || new RegExp(`^\\s*func\\s*\\([^)]+\\)\\s*${symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\(`, "m").test(targetSrc);
      }
    } catch {}
    const rawSym = primarySym ?? "CanarySymbol";
    const symName = rawSym.split(".").pop()!;
    const symExported = /^[A-Z]/.test(rawSym);
    const useCrossPackage = Boolean(goInfo?.pkgImportPath && pkgName !== "main" && (!symbol || symExported));

    if (useCrossPackage && goInfo) {
      const pkgIdent = /^[A-Za-z_][A-Za-z0-9_]*$/.test(pkgName) ? pkgName : (goInfo.pkgName || "pkg");
      const canaryAbsPath = join(goInfo.modDir, "__jeito_canary__", "probe.go");
      const canaryRelPath = normRel(relative(projectRoot, canaryAbsPath));
      const specifier = goInfo.pkgImportPath;
      const refExpr = symbol?.includes(".") ? `${pkgIdent}.${symbol}` : `${pkgIdent}.${symName}`;
      const source = `package __jeito_canary__\nimport ${JSON.stringify(specifier)}\nvar _ = ${refExpr}\n`;
      return {
        canaryAbsPath,
        canaryRelPath,
        specifier,
        source,
        targetSymbols,
        goInfo,
        targetIsGoMethod,
        usedBarrel: false,
        isCrossPackageGo: true,
        isRustCrateRoot: false,
      };
    }

    const canaryAbsPath = join(dir, "__jeito_canary_caller__.go");
    const canaryRelPath = normRel(relative(projectRoot, canaryAbsPath));
    const specifier = goInfo?.pkgImportPath ?? pkgName;
    const callExpr = targetIsGoMethod ? `x.${symName}()` : `${symName}`;
    const source = `package ${pkgName}\nfunc __jeitoCanaryProbe(x any) {\n\t_ = ${callExpr}\n}\n`;
    return {
      canaryAbsPath,
      canaryRelPath,
      specifier,
      source,
      targetSymbols,
      goInfo,
      targetIsGoMethod,
      usedBarrel: false,
      isCrossPackageGo: false,
      isRustCrateRoot: false,
    };
  }

  // Python canary (relative module imports + preserves <4-char exported symbols like `def run()`)
  if (ext === ".py" || ext === ".pyi") {
    const canaryAbsPath = join(dir, "__jeito_canary_caller__.py");
    const canaryRelPath = normRel(relative(projectRoot, canaryAbsPath));
    const isInit = stem === "__init__";
    const specifier = isInit ? "." : `.${stem}`;
    const safeIdent = primarySym && /^[A-Za-z_][A-Za-z0-9_]*$/.test(primarySym) ? primarySym : undefined;
    const source = isInit
      ? (safeIdent
        ? `from . import ${safeIdent}\ndef __jeito_canary_probe():\n    return ${safeIdent}\n`
        : `from . import *\ndef __jeito_canary_probe():\n    return None\n`)
      : (safeIdent
        ? `from .${stem} import ${safeIdent}\ndef __jeito_canary_probe():\n    return ${safeIdent}\n`
        : `from . import ${stem}\nfrom .${stem} import *\ndef __jeito_canary_probe():\n    return ${stem}\n`);
    return {
      canaryAbsPath,
      canaryRelPath,
      specifier,
      source,
      targetSymbols,
      targetIsGoMethod: false,
      usedBarrel: false,
      isCrossPackageGo: false,
      isRustCrateRoot: false,
    };
  }

  // Rust canary (`use crate::<modPath>::<sym>;` and `use crate::<sym>;` for crate root `src/lib.rs` / `src/main.rs`)
  if (ext === ".rs") {
    const relFromRoot = normRel(relative(projectRoot, canonicalPath));
    let crateSrcRel = "";
    let innerRel = relFromRoot;
    if (relFromRoot.startsWith("src/")) {
      crateSrcRel = "src";
      innerRel = relFromRoot.slice(4);
    } else {
      const idx = relFromRoot.indexOf("/src/");
      if (idx >= 0) {
        crateSrcRel = relFromRoot.slice(0, idx + 4);
        innerRel = relFromRoot.slice(idx + 5);
      } else {
        crateSrcRel = normRel(relative(projectRoot, dir));
        innerRel = rawBase;
      }
    }

    const isCrateRoot = innerRel === "lib.rs" || innerRel === "main.rs";
    const canaryAbsPath = crateSrcRel
      ? join(projectRoot, crateSrcRel, "__jeito_canary_caller__.rs")
      : join(dir, "__jeito_canary_caller__.rs");
    const canaryRelPath = normRel(relative(projectRoot, canaryAbsPath));
    const safeIdent = primarySym && /^[A-Za-z_][A-Za-z0-9_]*$/.test(primarySym) ? primarySym : undefined;
    const safeQualPath = !safeIdent && primarySym && /^[A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z_][A-Za-z0-9_]*)+$/.test(primarySym)
      ? primarySym
      : undefined;

    if (isCrateRoot) {
      const specifier = safeIdent ? `crate::${safeIdent}` : safeQualPath ? `crate::${safeQualPath.split("::")[0]}` : "crate";
      const source = safeIdent
        ? `use crate::${safeIdent};\nfn __jeito_canary_probe() {\n    let _ = ${safeIdent};\n}\n`
        : safeQualPath
          ? `use crate::*;\nfn __jeito_canary_probe() {\n    let _ = ${safeQualPath};\n}\n`
          : `use crate::*;\nfn __jeito_canary_probe() {}\n`;
      return {
        canaryAbsPath,
        canaryRelPath,
        specifier,
        source,
        targetSymbols,
        targetIsGoMethod: false,
        usedBarrel: false,
        isCrossPackageGo: false,
        isRustCrateRoot: true,
      };
    }

    const modPath = innerRel
      .replace(/\.rs$/i, "")
      .replace(/\/mod$/i, "")
      .split("/")
      .filter(Boolean)
      .join("::");
    const specifier = modPath ? `crate::${modPath}` : `crate::${stem}`;
    const source = safeIdent
      ? `use ${specifier}::${safeIdent};\nfn __jeito_canary_probe() {\n    let _ = ${safeIdent};\n}\n`
      : safeQualPath
        ? `use ${specifier}::*;\nfn __jeito_canary_probe() {\n    let _ = ${safeQualPath};\n}\n`
        : `use ${specifier}::*;\nfn __jeito_canary_probe() {}\n`;
    return {
      canaryAbsPath,
      canaryRelPath,
      specifier,
      source,
      targetSymbols,
      targetIsGoMethod: false,
      usedBarrel: false,
      isCrossPackageGo: false,
      isRustCrateRoot: false,
    };
  }

  return null;
}
/**
 * Run the `<15ms` Planted-Canary Self-Check when `refs` reports 0 callers.
 * Never writes to disk; downgrades to `verified: false` if scan was capped OR canary is missed.
 */
export async function verifyZeroCallersWithCanary(
  options: VerifyZeroCallersOptions,
): Promise<NegativeProofResult> {
  const started = performance.now();
  const elapsed = () => Number((performance.now() - started).toFixed(2));

  if (options.capped === true || options.complete === false) {
    return {
      verified: false,
      method: "planted_canary",
      reason: "scan_capped",
      detail: "Caller scan was capped or incomplete; 0 callers cannot be proven.",
      elapsedMs: elapsed(),
    };
  }

  if (options.completeness === "unsupported") {
    return {
      verified: false,
      method: "planted_canary",
      reason: "unsupported_language",
      detail: "Language/file type is unsupported for exact caller resolution.",
      elapsedMs: elapsed(),
    };
  }

  const canary = synthesizeCanaryCaller({
    canonicalPath: options.canonicalPath,
    projectRoot: options.projectRoot,
    symbol: options.symbol,
  });

  if (!canary) {
    return {
      verified: false,
      method: "planted_canary",
      reason: "non_code_target",
      detail: "Unable to synthesize a planted canary caller for this file type.",
      elapsedMs: elapsed(),
    };
  }

  if (options.probeOverride) {
    const detected = Boolean(options.probeOverride({
      path: canary.canaryRelPath,
      specifier: canary.specifier,
      source: canary.source,
    }));
    return detected
      ? {
        verified: true,
        method: "planted_canary",
        canarySpecifier: canary.specifier,
        canaryPath: canary.canaryRelPath,
        elapsedMs: elapsed(),
      }
      : {
        verified: false,
        method: "planted_canary",
        reason: "canary_missed",
        detail: `Planted canary probe missed virtual caller importing '${canary.specifier}'.`,
        canarySpecifier: canary.specifier,
        canaryPath: canary.canaryRelPath,
        elapsedMs: elapsed(),
      };
  }

  // 1. Verify the real line/symbol caller matcher detects our planted canary!
  const matchedLines = matchCallerInContent({
    candPath: canary.canaryAbsPath,
    candContent: canary.source,
    dispPath: canary.canaryRelPath,
    targetPath: options.canonicalPath,
    symbol: options.symbol,
    targetSymbols: canary.targetSymbols,
    goInfo: canary.goInfo,
    targetIsGoMethod: canary.targetIsGoMethod,
  });

  if (matchedLines.length === 0) {
    return {
      verified: false,
      method: "planted_canary",
      reason: "canary_missed",
      detail: `Caller line matcher missed planted canary importing '${canary.specifier}'${options.symbol ? ` for symbol '${options.symbol}'` : ""}.`,
      canarySpecifier: canary.specifier,
      canaryPath: canary.canaryRelPath,
      resolverChecked: "direct_importer_matcher",
      elapsedMs: elapsed(),
    };
  }

  // 2. Verify importer/resolver reachability via active backend:
  //    - If `pi-nav` `graph.sqlite` is warm & enabled, test virtual overlay `op: "reach"` (`canary -> target`)!
  //    - Otherwise, test the fallback `matchesDirectImporterHeader` directly (catches real blind spots like `src/index.ts`!).
  const targetRel = normRel(relative(options.projectRoot, options.canonicalPath));
  const canQueryNative = options.completeness === "exact"
    && process.env.PI_NAV_DISABLE_AUTO_GRAPH !== "1"
    && targetRel && !targetRel.startsWith("..")
    && canary.canaryRelPath && !canary.canaryRelPath.startsWith("..")
    && !options.signal?.aborted;

  if (canQueryNative) {
    const reachRes = await graphQueryWithPiNav<{
      ready?: boolean;
      reachable?: boolean;
    }>({
      root: options.projectRoot,
      op: "reach",
      from: canary.canaryRelPath,
      to: targetRel,
      maxDepth: 2,
      overrides: { [canary.canaryRelPath]: canary.source },
      timeoutMs: 80,
      signal: options.signal,
    }).catch(() => undefined);

    if (reachRes?.ready === true) {
      if (reachRes.reachable === true) {
        return {
          verified: true,
          method: "planted_canary",
          canarySpecifier: canary.specifier,
          canaryPath: canary.canaryRelPath,
          resolverChecked: "pi_nav_overlay",
          elapsedMs: elapsed(),
        };
      }
      // Note: for same-package Go files and Rust crate-root `lib.rs`/`main.rs` (`use crate::sym;`),
      // `pi-nav` `reach` checks module-file imports rather than intra-package/crate-root symbol exports;
      // fall through to `matchesDirectImporterHeader` for verification.
      const allowFallbackAfterReach = (extname(options.canonicalPath).toLowerCase() === ".go" && !canary.isCrossPackageGo)
        || canary.isRustCrateRoot;
      if (!allowFallbackAfterReach) {
        return {
          verified: false,
          method: "planted_canary",
          reason: "canary_missed",
          detail: `Native pi-nav module resolver failed to link planted canary (${canary.canaryRelPath} -> ${targetRel}).`,
          canarySpecifier: canary.specifier,
          canaryPath: canary.canaryRelPath,
          resolverChecked: "pi_nav_overlay",
          elapsedMs: elapsed(),
        };
      }
    }
  }

  // Cold fallback (pi-nav warm overlay not active): for TS/JS barrel re-exports, test direct `./<leaf>` canary
  // so cold repos don't emit false `[UNPROVEN NEGATIVE]` simply because direct-importer header doesn't resolve barrels.
  let fallbackCanary = canary;
  if (canary.usedBarrel) {
    const directCanary = synthesizeCanaryCaller({
      canonicalPath: options.canonicalPath,
      projectRoot: options.projectRoot,
      symbol: options.symbol,
      allowBarrel: false,
    });
    if (directCanary) {
      const directMatchedLines = matchCallerInContent({
        candPath: directCanary.canaryAbsPath,
        candContent: directCanary.source,
        dispPath: directCanary.canaryRelPath,
        targetPath: options.canonicalPath,
        symbol: options.symbol,
        targetSymbols: directCanary.targetSymbols,
        goInfo: directCanary.goInfo,
        targetIsGoMethod: directCanary.targetIsGoMethod,
      });
      if (directMatchedLines.length === 0) {
        return {
          verified: false,
          method: "planted_canary",
          reason: "canary_missed",
          detail: `Caller line matcher missed direct planted canary importing '${directCanary.specifier}'${options.symbol ? ` for symbol '${options.symbol}'` : ""}.`,
          canarySpecifier: directCanary.specifier,
          canaryPath: directCanary.canaryRelPath,
          resolverChecked: "direct_importer_matcher",
          elapsedMs: elapsed(),
        };
      }
      fallbackCanary = directCanary;
    }
  }

  // Fallback importer header check (runs whenever native graph wasn't warm/enabled, or crate-root / same-pkg Go)
  const importerDetected = matchesDirectImporterHeader({
    canonicalPath: options.canonicalPath,
    projectRoot: options.projectRoot,
    candPath: fallbackCanary.canaryAbsPath,
    header: fallbackCanary.source,
    targetSymbol: options.symbol ?? fallbackCanary.targetSymbols[0],
  });

  if (!importerDetected) {
    return {
      verified: false,
      method: "planted_canary",
      reason: "canary_missed",
      detail: `Direct importer scanner missed planted canary importing '${fallbackCanary.specifier}' (e.g. generic index dir or unindexed specifier).`,
      canarySpecifier: fallbackCanary.specifier,
      canaryPath: fallbackCanary.canaryRelPath,
      resolverChecked: "direct_importer_matcher",
      elapsedMs: elapsed(),
    };
  }

  return {
    verified: true,
    method: "planted_canary",
    canarySpecifier: fallbackCanary.specifier,
    canaryPath: fallbackCanary.canaryRelPath,
    resolverChecked: "direct_importer_matcher",
    elapsedMs: elapsed(),
  };
}
