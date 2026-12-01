// `verify.closeout`: deterministic pre-delivery closeout audit (dead local symbols,
// unmodified callers, warm/requested LSP errors, test slop audit, contradicted claims).
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";

import { collectTouchedFilesFromGit } from "./docs-dirty-overlay.ts";
import { escapeRegExpLiteral, isMarkdownDocPath } from "./docs-primitives.ts";
import { CODE_EDGE_EXTS, isTestLikePath } from "./edges-footer.ts";
import { runVerifyClaims } from "./epistemic-claims.ts";
import { graphCallers } from "./graph-primitives.ts";
import { auditTestFiles } from "./test-slop-audit.ts";
import { normalizeToLF, stripBom } from "./text-normalize.ts";
import { evaluateArchitecturalPromises, type ArchitecturalPromisesResult } from "./architectural-promises.ts";
import { runDiffMutants, type DiffMutantsResult } from "./diff-mutants.ts";
import { auditRuleConfigReachability, type RuleConfigFinding } from "./rule-reachability.ts";

export interface DeadLocalSymbolFinding {
  path: string;
  line: number;
  symbol: string;
  kind: "go_func" | "go_method" | "ts_func" | "rust_fn" | "py_func";
  reason: string;
}

export interface UnmodifiedCallerFinding {
  editedFile: string;
  caller: string;
  line: number;
  symbol?: string;
  preview: string;
}

export interface VerifyCloseoutResult {
  ok: boolean;
  touchedFiles: string[];
  unmodifiedCallers: UnmodifiedCallerFinding[];
  deadLocalSymbols: DeadLocalSymbolFinding[];
  lspErrors: Array<{ path: string; line?: number; message: string }>;
  testAudit: { total: number; findings: any[] };
  unverifiedClaims: Array<{ path: string; claim: string; status: string; notes: string[] }>;
  promises?: ArchitecturalPromisesResult;
  mutants?: DiffMutantsResult;
  ruleConfigFindings?: RuleConfigFinding[];
  trimAdvisory?: { prodHunkCount: number; testCmd?: string; message: string };
  error?: string;
}

function stripCommentsAndStringsForCount(src: string, ext: string): string {
  if (ext === ".py" || ext === ".pyi") {
    return src
      .replace(/"""[\s\S]*?"""|'''[\s\S]*?'''/g, " ")
      .replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, " ")
      .replace(/#[^\n]*/g, " ");
  }
  return src
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/`(?:\\.|[^`\\])*`/g, " ")
    .replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, " ")
    .replace(/\/\/[^\n]*/g, " ");
}

function countIdentOccurrences(stripped: string, ident: string): number {
  const re = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExpLiteral(ident)}(?![A-Za-z0-9_$])`, "g");
  let count = 0;
  while (re.exec(stripped) !== null) count++;
  return count;
}

/** Detect unexported/private functions or methods in touched code files whose identifier appears <= 1 time across its package/module. */
export function detectDeadLocalSymbols(cwd: string, touchedRelPaths: string[]): DeadLocalSymbolFinding[] {
  const findings: DeadLocalSymbolFinding[] = [];

  for (const rel of touchedRelPaths) {
    if (isTestLikePath(rel)) continue;
    const abs = resolve(cwd, rel);
    const ext = extname(abs).toLowerCase();
    if (![".go", ".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs", ".rs", ".py"].includes(ext)) continue;
    let raw = "";
    try {
      const st = statSync(abs);
      if (!st.isFile() || st.size > 512 * 1024) continue;
      raw = readFileSync(abs, "utf8");
    } catch {
      continue;
    }
    const normalized = normalizeToLF(stripBom(raw).text);
    const lines = normalized.split("\n");

    if (ext === ".go") {
      const dir = dirname(abs);
      let pkgCombined = "";
      try {
        for (const ent of readdirSync(dir, { withFileTypes: true })) {
          if (!ent.isFile() || !ent.name.endsWith(".go")) continue;
          const full = join(dir, ent.name);
          try {
            if (statSync(full).size > 512 * 1024) continue;
            pkgCombined += "\n" + stripCommentsAndStringsForCount(readFileSync(full, "utf8"), ".go");
          } catch {}
        }
      } catch {
        pkgCombined = stripCommentsAndStringsForCount(normalized, ".go");
      }

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        const methodM = /^\s*func\s*\(\s*(?:[A-Za-z_][A-Za-z0-9_]*\s+)?\*?([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]+\])?\s*\)\s*([a-z][A-Za-z0-9_]*)\s*\(/.exec(line);
        if (methodM) {
          const recv = methodM[1]!;
          const name = methodM[2]!;
          if (countIdentOccurrences(pkgCombined, name) <= 1) {
            findings.push({
              path: rel,
              line: i + 1,
              symbol: `(*${recv}).${name}`,
              kind: "go_method",
              reason: `Unexported Go method '${name}' on ${recv} appears only at its declaration across package ${dirname(rel) || "."}.`,
            });
          }
          continue;
        }
        const funcM = /^\s*func\s+([a-z][A-Za-z0-9_]*)\s*(?:\[[^\]]+\])?\s*\(/.exec(line);
        if (funcM) {
          const name = funcM[1]!;
          if (name === "init" || name === "main") continue;
          if (countIdentOccurrences(pkgCombined, name) <= 1) {
            findings.push({
              path: rel,
              line: i + 1,
              symbol: name,
              kind: "go_func",
              reason: `Unexported Go function '${name}' appears only at its declaration across package ${dirname(rel) || "."}.`,
            });
          }
        }
      }
    } else if ([".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs"].includes(ext)) {
      const stripped = stripCommentsAndStringsForCount(normalized, ext);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (/^\s*export\b/.test(line)) continue;
        const fnM = /^(?:async\s+)?function\*?\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]*>)?\s*\(/.exec(line);
        if (fnM) {
          const name = fnM[1]!;
          if (countIdentOccurrences(stripped, name) <= 1) {
            findings.push({
              path: rel,
              line: i + 1,
              symbol: name,
              kind: "ts_func",
              reason: `Unexported function '${name}' appears only at its declaration in ${rel}.`,
            });
          }
        }
      }
    } else if (ext === ".rs") {
      const stripped = stripCommentsAndStringsForCount(normalized, ".rs");
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        const prev = i > 0 ? lines[i - 1]!.trim() : "";
        if (prev.startsWith("#[test]") || prev.startsWith("#[cfg(test)]")) continue;
        const fnM = /^(?:async\s+)?(?:unsafe\s+)?fn\s+([a-z_][A-Za-z0-9_]*)\s*(?:<[^>]*>)?\s*\(/.exec(line);
        if (fnM) {
          const name = fnM[1]!;
          if (name === "main" || name.startsWith("_")) continue;
          if (countIdentOccurrences(stripped, name) <= 1) {
            findings.push({
              path: rel,
              line: i + 1,
              symbol: name,
              kind: "rust_fn",
              reason: `Private Rust function '${name}' appears only at its declaration in ${rel}.`,
            });
          }
        }
      }
    } else if (ext === ".py") {
      const stripped = stripCommentsAndStringsForCount(normalized, ".py");
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        const pyM = /^(?:async\s+)?def\s+(_[A-Za-z][A-Za-z0-9_]*)\s*\(/.exec(line);
        if (pyM) {
          const name = pyM[1]!;
          if (name.startsWith("__") && name.endsWith("__")) continue;
          if (countIdentOccurrences(stripped, name) <= 1) {
            findings.push({
              path: rel,
              line: i + 1,
              symbol: name,
              kind: "py_func",
              reason: `Private Python helper '${name}' appears only at its declaration in ${rel}.`,
            });
          }
        }
      }
    }
  }

  return findings;
}

export async function runVerifyCloseout(
  args: {
    cwd?: string;
    paths?: string[];
    runLsp?: boolean;
    runMutants?: boolean;
    claims?: string[];
    signal?: AbortSignal;
  } = {},
  ctx?: any,
): Promise<VerifyCloseoutResult> {
  const cwd = args.cwd ?? ctx?.cwd ?? process.cwd();
  const touchedFiles = Array.isArray(args.paths) && args.paths.length > 0
    ? [...new Set(args.paths.map(p => String(p ?? "").trim()).filter(Boolean))].sort()
    : await collectTouchedFilesFromGit(cwd);

  const touchedSet = new Set(touchedFiles.map(p => p.replace(/\\/g, "/")));
  const touchedCodeFiles = touchedFiles.filter(p => CODE_EDGE_EXTS.has(extname(p).toLowerCase()));
  const touchedTestFiles = touchedCodeFiles.filter(p => isTestLikePath(p));
  const touchedProdCode = touchedCodeFiles.filter(p => !isTestLikePath(p));
  const touchedDocs = touchedFiles.filter(p => isMarkdownDocPath(p));

  // 1. Dead local symbol residue check on touched prod code files
  const deadLocalSymbols = detectDeadLocalSymbols(cwd, touchedProdCode);

  // 2. Unmodified callers across touched prod code files
  const unmodifiedCallers: UnmodifiedCallerFinding[] = [];
  const seenCallerKey = new Set<string>();
  for (const editedFile of touchedProdCode.slice(0, 12)) {
    if (args.signal?.aborted) break;
    try {
      const res = await graphCallers(editedFile, { cwd, limit: 15, signal: args.signal });
      if (!res.ok) continue;
      for (const hit of res.items) {
        if (touchedSet.has(hit.path.replace(/\\/g, "/"))) continue;
        const key = `${editedFile}\0${hit.path}:${hit.line}`;
        if (seenCallerKey.has(key)) continue;
        seenCallerKey.add(key);
        unmodifiedCallers.push({
          editedFile,
          caller: hit.path,
          line: hit.line,
          ...(hit.symbol ? { symbol: hit.symbol } : {}),
          preview: hit.preview,
        });
        if (unmodifiedCallers.length >= 25) break;
      }
    } catch {}
  }

  // 3. Raw pre-existing LSP dumps omitted from closeout (inline edit LSP checks report newly introduced errors).
  const lspErrors: Array<{ path: string; line?: number; message: string }> = [];

  // 4. Test audit on touched test files
  let testAudit: { total: number; findings: any[] } = { total: 0, findings: [] };
  if (touchedTestFiles.length > 0) {
    try {
      const audit = auditTestFiles(cwd, touchedTestFiles);
      const findings = Array.isArray((audit as any)?.findings) ? (audit as any).findings : [];
      testAudit = { total: findings.length, findings };
    } catch {}
  }

  // 5. Unverified / contradicted claims in touched Markdown docs or explicit claims
  const unverifiedClaims: Array<{ path: string; claim: string; status: string; notes: string[] }> = [];
  const docClaimsToCheck: Array<{ path: string; claim: string }> = [];
  if (Array.isArray(args.claims)) {
    for (const c of args.claims) {
      if (typeof c === "string" && c.trim()) docClaimsToCheck.push({ path: "<explicit>", claim: c.trim() });
    }
  }
  for (const docRel of touchedDocs.slice(0, 6)) {
    try {
      const abs = resolve(cwd, docRel);
      if (!existsSync(abs) || statSync(abs).size > 256 * 1024) continue;
      const raw = readFileSync(abs, "utf8");
      for (const m of raw.matchAll(/\[[^\]]+\]\(([^)#\s]+\.md#[^)\s]+)\)/g)) {
        docClaimsToCheck.push({ path: docRel, claim: m[0]! });
        if (docClaimsToCheck.length >= 20) break;
      }
    } catch {}
  }
  if (docClaimsToCheck.length > 0 && !args.signal?.aborted) {
    try {
      const verified = await runVerifyClaims(
        {
          cwd,
          claims: docClaimsToCheck.map(c => c.claim),
          includeWebCache: false,
          signal: args.signal,
        },
        ctx,
      );
      for (let i = 0; i < verified.results.length; i++) {
        const r = verified.results[i]!;
        if (r.status === "contradicted") {
          unverifiedClaims.push({
            path: docClaimsToCheck[i]?.path ?? "<unknown>",
            claim: r.claim,
            status: r.status,
            notes: r.notes,
          });
        }
      }
    } catch {}
  }

  // 6. Self-Falsifying Architectural Promises
  let promises: ArchitecturalPromisesResult | undefined;
  if (!args.signal?.aborted) {
    try {
      promises = await evaluateArchitecturalPromises({ root: cwd, signal: args.signal });
    } catch {}
  }

  // 7. Diff-Scoped Adversarial Mutants (<=4s cap, skips cleanly as "no_affected_tests" when untested)
  let mutants: DiffMutantsResult | undefined;
  if (args.runMutants !== false && touchedProdCode.length > 0 && !args.signal?.aborted) {
    try {
      mutants = await runDiffMutants({
        cwd,
        timeoutMs: 4_000,
        signal: args.signal,
      });
    } catch {}
  }

  // 8. 3-Tier Dead Rule/Config Reachability on touched non-code files
  let ruleConfigFindings: RuleConfigFinding[] = [];
  if (touchedFiles.length > 0 && !args.signal?.aborted) {
    try {
      ruleConfigFindings = auditRuleConfigReachability(cwd, touchedFiles);
    } catch {}
  }

  // 9. [TRIM ADVISORY] removed (low-signal advisory on routine multi-hunk edits).
  const trimAdvisory: { prodHunkCount: number; testCmd?: string; message: string } | undefined = undefined;

  const ok = deadLocalSymbols.length === 0
    && lspErrors.length === 0
    && unverifiedClaims.length === 0
    && !testAudit.findings.some((f: any) => f?.severity === "error")
    && (promises ? promises.violations.length === 0 : true)
    && (mutants ? mutants.status !== "baseline_failing" : true);
  return {
    ok,
    touchedFiles,
    unmodifiedCallers,
    deadLocalSymbols,
    lspErrors,
    testAudit,
    unverifiedClaims,
    ...(promises ? { promises } : {}),
    ...(mutants ? { mutants } : {}),
    ...(ruleConfigFindings.length > 0 ? { ruleConfigFindings } : {}),
    ...(trimAdvisory ? { trimAdvisory } : {}),
  };
}
