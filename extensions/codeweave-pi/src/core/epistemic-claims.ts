// `verify.claims`: deterministic backticked repo path, Markdown [link](file.md#slug) heading anchor,
// Markdown section selector, pi-nav symbol, and package.json/Cargo.toml version checks +
// cached S1 claim grounding across code, docs, and .cache/web/ preserving source_url.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

import {
  collectMarkdownHeadingSlugs,
  extractQuoteSpans,
  parseDirtyDocSections,
  type DirtyDocSection,
} from "./docs-dirty-overlay.ts";
import {
  escapeRegExpLiteral,
  extractFrontmatterSourceUrl,
  isIndexableDocPath,
  queryTerms,
  resolveContainedWorkspacePath,
  safeRealpathOrResolve,
  slugifyMarkdownHeading,
} from "./docs-primitives.ts";
import { runDocsMatrix } from "./epistemic-matrix.ts";
import { readOpenRouterApiKey } from "./navigation-config.ts";
import { callPiNav, type PiNavCaller } from "./pi-nav-native.ts";
import { detectProjectRoot } from "./project-root.ts";
import { callS1ClaimGrounding } from "./s1-client.ts";

export interface DeterministicClaimCheck {
  kind: "repo_path" | "markdown_anchor" | "section" | "symbol" | "package_version";
  target: string;
  ok: boolean;
  detail: string;
}

export interface ClaimEvidenceItem {
  sourceKind: "code" | "docs" | "web_cache";
  path: string;
  selector?: string;
  lines?: string;
  excerpt: string;
  source_url?: string;
}

export interface VerifiedClaimOutcome {
  claim: string;
  status: "verified" | "contradicted" | "unverified";
  confidence: number;
  deterministicChecks: DeterministicClaimCheck[];
  evidence: ClaimEvidenceItem[];
  notes: string[];
}

export interface VerifyClaimsResult {
  ok: boolean;
  results: VerifiedClaimOutcome[];
  summary: { total: number; verified: number; contradicted: number; unverified: number };
  error?: string;
}

export type S1ClaimGrounder = (input: {
  claim: string;
  evidence: Array<{ sourceKind: "code" | "docs" | "web_cache"; path: string; excerpt: string; source_url?: string }>;
}) => Promise<{ status: "verified" | "contradicted" | "unverified"; confidence: number; reason?: string }>;

const CODE_FILE_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|rs|go|java|kt|rb|php|cs|cpp|cc|c|h|hpp|swift|scala|sh|bash|zsh|sql)$/i;
const BARE_CODE_PATH_RE = /(?:^|[\s(`"'[])((?:[A-Za-z0-9_@.-]+\/)+[A-Za-z0-9_.-]+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|rs|go|java|kt|rb|php|cs|cpp|cc|c|h|hpp|swift|scala|sh|bash|zsh|sql))(?=$|[\s)`"',;:.!?\]])/g;
const MARKDOWN_SECTION_SELECTOR_RE = /(?:^|[\s(`"'[])(((?:[A-Za-z0-9_@.-]+\/)*[A-Za-z0-9_.-]+\.(?:md|mdx|markdown))(?:::|:)([^,:\s#`"')\]}]+(?:\/[^,:\s#`"')\]}]+)*#[0-6]))(?=$|[\s)`"',;.!?\]])/gi;
const NON_SYMBOL_DOT_SEGMENTS = new Set([
  "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "json", "md", "mdx", "yaml", "yml",
  "toml", "txt", "py", "rs", "go", "sh", "sql", "com", "org", "io", "dev", "net", "edu", "gov",
]);

function sourceContainsIdentifier(raw: string, ident: string): boolean {
  const escaped = escapeRegExpLiteral(ident);
  return new RegExp(`(?<![A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])`).test(raw);
}

function versionsMatch(actual: string, claimed: string): boolean {
  if (actual === claimed) return true;
  const claimedParts = claimed.split(".");
  // Segment-bounded prefix match only when claimed version omits patch/minor ("1.2" matches "1.2.3", never "1.2.3" matching "1.2.30").
  if (claimedParts.length < 3 && actual.startsWith(`${claimed}.`)) return true;
  return false;
}

function loadManifestVersions(projectRoot: string, cwd: string): Map<string, Array<{ version: string; source: string }>> {
  const versions = new Map<string, Array<{ version: string; source: string }>>();
  const add = (name: string, ver: string, source: string) => {
    const key = name.toLowerCase();
    const list = versions.get(key) ?? [];
    list.push({ version: ver.replace(/^[\^~>=<=\s]+/, ""), source });
    versions.set(key, list);
  };

  const probeDirs = [...new Set([cwd, projectRoot])];
  const visited = new Set<string>();
  const scanManifests = (dir: string, depth = 0) => {
    if (depth > 3 || visited.has(dir)) return;
    visited.add(dir);
    const pkgPath = join(dir, "package.json");
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
        const rel = relative(projectRoot, pkgPath).replace(/\\/g, "/") || "package.json";
        if (typeof pkg.name === "string" && typeof pkg.version === "string") add(pkg.name, pkg.version, rel);
        for (const section of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
          const deps = pkg[section];
          if (deps && typeof deps === "object") {
            for (const [dep, ver] of Object.entries(deps)) {
              if (typeof ver === "string") add(dep, ver, rel);
            }
          }
        }
      } catch {}
    }
    const cargoPath = join(dir, "Cargo.toml");
    if (existsSync(cargoPath)) {
      try {
        const raw = readFileSync(cargoPath, "utf8");
        const rel = relative(projectRoot, cargoPath).replace(/\\/g, "/") || "Cargo.toml";
        const pkgName = raw.match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1];
        const pkgVer = raw.match(/^\s*version\s*=\s*"([^"]+)"/m)?.[1];
        if (pkgName && pkgVer) add(pkgName, pkgVer, rel);
        for (const m of raw.matchAll(/^\s*([A-Za-z0-9_-]+)\s*=\s*(?:"([^"]+)"|\{[^}\n]*version\s*=\s*"([^"]+)")/gm)) {
          const dep = m[1]!;
          const ver = m[2] ?? m[3];
          if (dep !== "name" && dep !== "version" && dep !== "edition" && ver && /^\^?~?\d+\.\d+/.test(ver)) {
            add(dep, ver, rel);
          }
        }
      } catch {}
    }
    let ents;
    try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of ents) {
      if (!ent.isDirectory()) continue;
      if (["node_modules", ".git", "target", "dist", "build", ".venv", ".cache", ".tmp"].includes(ent.name)) continue;
      scanManifests(join(dir, ent.name), depth + 1);
    }
  };
  for (const dir of probeDirs) scanManifests(dir);
  return versions;
}

function searchWebCacheEvidence(projectRoot: string, cwd: string, terms: string[]): ClaimEvidenceItem[] {
  const dirs = [...new Set([join(cwd, ".cache", "web"), join(projectRoot, ".cache", "web")])].filter(existsSync);
  const results: ClaimEvidenceItem[] = [];
  const walk = (dir: string, depth = 0) => {
    if (depth > 4 || results.length >= 4) return;
    let ents;
    try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of ents) {
      if (results.length >= 4) break;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) walk(full, depth + 1);
      else if (ent.isFile() && isIndexableDocPath(ent.name)) {
        try {
          if (statSync(full).size > 512 * 1024) continue;
          const raw = readFileSync(full, "utf8");
          const lower = raw.toLowerCase();
          const hits = terms.filter(t => lower.includes(t));
          if (hits.length === 0) continue;
          const source_url = extractFrontmatterSourceUrl(raw);
          const spans = extractQuoteSpans(raw, 1, terms, 1);
          const rel = relative(projectRoot, full).replace(/\\/g, "/");
          results.push({
            sourceKind: "web_cache",
            path: rel,
            ...(spans[0] ? { lines: `L${spans[0].startLine}..L${spans[0].endLine}` } : {}),
            excerpt: spans[0]?.quote ?? raw.slice(0, 240),
            ...(source_url ? { source_url } : {}),
          });
        } catch {}
      }
    }
  };
  for (const d of dirs) walk(d);
  return results;
}

/** `verify.claims`: deterministic repo path, Markdown anchor, pi-nav symbol, manifest version + cached S1 grounding. */
export async function runVerifyClaims(args: {
  claims?: string[];
  claim?: string;
  cwd?: string;
  scope?: string;
  includeWebCache?: boolean;
  s1Ground?: S1ClaimGrounder;
  openRouterApiKey?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  callNative?: PiNavCaller;
}, ctx?: any): Promise<VerifyClaimsResult> {
  const cwd = args.cwd ?? ctx?.cwd ?? process.cwd();
  const scopeDir = args.scope ? resolve(cwd, args.scope) : cwd;
  const projectRoot = detectProjectRoot(scopeDir).root;
  const claims = Array.isArray(args.claims)
    ? args.claims.map(c => String(c ?? "").trim()).filter(Boolean)
    : typeof args.claim === "string" && args.claim.trim()
      ? [args.claim.trim()]
      : [];
  if (claims.length === 0) {
    return { ok: false, results: [], summary: { total: 0, verified: 0, contradicted: 0, unverified: 0 }, error: "verify.claims requires claims[]" };
  }

  const callNative = args.callNative ?? callPiNav;
  const canonicalProjectRoot = safeRealpathOrResolve(projectRoot);
  const resolveWorkspacePath = (rawPath: string) =>
    resolveContainedWorkspacePath(canonicalProjectRoot, cwd, projectRoot, rawPath);
  const manifests = loadManifestVersions(projectRoot, cwd);
  const openRouterKey = args.openRouterApiKey ?? readOpenRouterApiKey(process.env);
  const results: VerifiedClaimOutcome[] = [];

  for (const claim of claims) {
    const checks: DeterministicClaimCheck[] = [];
    const evidence: ClaimEvidenceItem[] = [];
    const notes: string[] = [];
    const terms = queryTerms(claim);
    const checkedTokens: string[] = [];

    // 1. Markdown links: `[label](file.md#slug)`
    for (const m of claim.matchAll(/\[[^\]]+\]\(([^)\s]+)\)/g)) {
      const target = m[1]!;
      if (/^https?:\/\//i.test(target)) continue;
      checkedTokens.push(m[0]!);
      const [filePart, anchorPart] = target.split("#");
      if (!filePart) continue;
      const resolvedTarget = resolveWorkspacePath(filePart);
      if (resolvedTarget.status === "escaped") {
        checks.push({ kind: "markdown_anchor", target, ok: false, detail: `Path escapes workspace root: ${filePart}` });
        continue;
      }
      if (resolvedTarget.status === "missing") {
        checks.push({ kind: "markdown_anchor", target, ok: false, detail: `Linked file not found: ${filePart}` });
        continue;
      }
      if (anchorPart) {
        const slugs = collectMarkdownHeadingSlugs(resolvedTarget.canonical);
        const normAnchor = slugifyMarkdownHeading(anchorPart);
        const ok = slugs.has(normAnchor) || slugs.has(anchorPart.toLowerCase());
        checks.push({
          kind: "markdown_anchor",
          target,
          ok,
          detail: ok ? `Anchor #${anchorPart} verified in ${filePart}` : `Heading anchor #${anchorPart} not found in ${filePart}`,
        });
      } else {
        checks.push({ kind: "repo_path", target: filePart, ok: true, detail: `Linked file exists: ${filePart}` });
      }
    }

    // 1b. Markdown section selectors: `path::slug#level` or `path:slug#level` (backticked or bare)
    const checkedPaths = new Set<string>();
    const checkedSectionSelectors = new Set<string>();
    for (const m of claim.matchAll(MARKDOWN_SECTION_SELECTOR_RE)) {
      const rawSelector = m[1]!;
      const filePart = m[2]!;
      const sectionChunk = m[3]!;
      if (checkedSectionSelectors.has(rawSelector)) continue;
      checkedSectionSelectors.add(rawSelector);
      checkedTokens.push(`\`${rawSelector}\``, rawSelector);
      checkedPaths.add(filePart);
      const resolvedTarget = resolveWorkspacePath(filePart);
      if (resolvedTarget.status === "escaped") {
        checks.push({ kind: "section", target: rawSelector, ok: false, detail: `Path escapes workspace root: ${filePart}` });
        continue;
      }
      if (resolvedTarget.status === "missing") {
        checks.push({ kind: "section", target: rawSelector, ok: false, detail: `Document not found: ${filePart}` });
        continue;
      }
      let matchedSection: DirtyDocSection | undefined;
      let availableChunks: string[] = [];
      try {
        const raw = readFileSync(resolvedTarget.canonical, "utf8");
        const sections = parseDirtyDocSections(filePart, raw);
        const needle = sectionChunk.toLowerCase();
        const prefix = `${filePart}::`;
        const chunks = sections.map(sec => ({
          sec,
          chunk: sec.selector.startsWith(prefix) ? sec.selector.slice(prefix.length) : sec.selector,
        }));
        availableChunks = chunks.map(c => c.chunk);
        matchedSection = chunks.find(c => c.chunk.toLowerCase() === needle)?.sec;
        if (!matchedSection && needle.includes("/")) {
          matchedSection = chunks.find(c => c.chunk.toLowerCase().endsWith(`/${needle}`))?.sec;
        }
        if (!matchedSection && !needle.includes("/")) {
          const leafMatches = chunks.filter(c => (c.chunk.toLowerCase().split("/").at(-1) ?? "") === needle);
          if (leafMatches.length === 1) matchedSection = leafMatches[0]!.sec;
        }
      } catch {}
      if (matchedSection) {
        checks.push({
          kind: "section",
          target: rawSelector,
          ok: true,
          detail: `Markdown section ${sectionChunk} verified in ${filePart} (L${matchedSection.startLine}..L${matchedSection.endLine})`,
        });
        evidence.push({
          sourceKind: "docs",
          path: filePart,
          selector: matchedSection.selector,
          lines: `L${matchedSection.startLine}..L${matchedSection.endLine}`,
          excerpt: matchedSection.body.slice(0, 300),
          ...(matchedSection.sourceUrl ? { source_url: matchedSection.sourceUrl } : {}),
        });
      } else {
        const sample = availableChunks.slice(0, 4).join(", ");
        checks.push({
          kind: "section",
          target: rawSelector,
          ok: false,
          detail: `Markdown section ${sectionChunk} not found in ${filePart}${sample ? ` (available: ${sample})` : ""}`,
        });
      }
    }

    // 2. Backticked repo paths & `file:Symbol` / `file::Symbol` references
    const resolvedCodeFiles: Array<{ path: string; canonical: string; raw: string }> = [];
    const codeSymbolChecks: DeterministicClaimCheck[] = [];
    const checkedSymbolTargets = new Set<string>();
    for (const m of claim.matchAll(/`([^`\n]{2,200})`/g)) {
      const token = m[1]!.trim();
      if (checkedSectionSelectors.has(token)) continue;
      const fileSym = /^([A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,8})(?:::|:)([A-Za-z_][A-Za-z0-9_]*)$/.exec(token);
      if (fileSym) {
        checkedTokens.push(m[0]!);
        const [, fp, sym] = fileSym;
        const resolvedTarget = resolveWorkspacePath(fp!);
        if (resolvedTarget.status === "escaped") {
          checks.push({ kind: "repo_path", target: fp!, ok: false, detail: `Path escapes workspace root: ${fp}` });
          continue;
        }
        if (resolvedTarget.status === "missing") {
          checks.push({ kind: "repo_path", target: fp!, ok: false, detail: `File not found: ${fp}` });
          continue;
        }
        const abs = resolvedTarget.canonical;
        checks.push({ kind: "repo_path", target: fp!, ok: true, detail: `File exists: ${fp}` });
        checkedPaths.add(fp!);
        let foundSym = false;
        let symRange = "";
        try {
          const out = await callNative({
            root: projectRoot,
            operation: "pi_nav_symbol_range",
            args: { path: abs, symbol: sym },
            timeoutMs: 3_000,
            signal: args.signal,
          });
          const data = out?.structured?.data as any;
          if (data && (Number.isInteger(data.start) || Number.isInteger(data.startLine) || (Array.isArray(data.ranges) && data.ranges.length > 0))) {
            foundSym = true;
            const s = data.start ?? data.startLine ?? data.ranges?.[0]?.start ?? 1;
            const e = data.end ?? data.endLine ?? data.ranges?.[0]?.end ?? s;
            symRange = `L${s}..L${e}`;
          }
        } catch {
          try {
            const raw = readFileSync(abs, "utf8");
            const re = new RegExp(`\\b(?:function|class|interface|type|const|let|var|enum|fn|struct|trait|def)\\s+${escapeRegExpLiteral(sym!)}\\b`);
            foundSym = re.test(raw);
          } catch {}
        }
        const symCheck: DeterministicClaimCheck = {
          kind: "symbol",
          target: token,
          ok: foundSym,
          detail: foundSym ? `Symbol ${sym} verified in ${fp}${symRange ? ` (${symRange})` : ""}` : `Symbol ${sym} not found in ${fp}`,
        };
        checks.push(symCheck);
        checkedSymbolTargets.add(sym!);
        if (CODE_FILE_EXT_RE.test(fp!)) codeSymbolChecks.push(symCheck);
        if (foundSym) {
          try {
            const raw = readFileSync(abs, "utf8");
            if (CODE_FILE_EXT_RE.test(fp!) && !resolvedCodeFiles.some(f => f.canonical === abs)) {
              resolvedCodeFiles.push({ path: fp!, canonical: abs, raw });
            }
            const spans = extractQuoteSpans(raw, 1, [sym!.toLowerCase(), ...terms], 1);
            evidence.push({
              sourceKind: "code",
              path: fp!,
              ...(symRange ? { lines: symRange } : {}),
              excerpt: spans[0]?.quote ?? `${fp} defines ${sym}`,
            });
          } catch {}
        }
        continue;
      }

      if (/^(?:[A-Za-z0-9_@.-]+\/)+[A-Za-z0-9_.-]+(?:\.[A-Za-z0-9]{1,10})?$/.test(token) || /^\/[^\s`]+$/.test(token) || /^(?:package\.json|Cargo\.toml|README\.md|AGENTS\.md)$/.test(token)) {
        if (checkedPaths.has(token)) continue;
        checkedPaths.add(token);
        checkedTokens.push(m[0]!);
        const resolvedTarget = resolveWorkspacePath(token);
        if (resolvedTarget.status === "escaped") {
          checks.push({ kind: "repo_path", target: token, ok: false, detail: `Path escapes workspace root: ${token}` });
          continue;
        }
        const ok = resolvedTarget.status === "ok";
        checks.push({
          kind: "repo_path",
          target: token,
          ok,
          detail: ok ? `Repo path exists: ${token}` : `Repo path not found: ${token}`,
        });
        if (ok && statSync(resolvedTarget.canonical).isFile() && statSync(resolvedTarget.canonical).size <= 256 * 1024) {
          const raw = readFileSync(resolvedTarget.canonical, "utf8");
          if (CODE_FILE_EXT_RE.test(token) && !resolvedCodeFiles.some(f => f.canonical === resolvedTarget.canonical)) {
            resolvedCodeFiles.push({ path: token, canonical: resolvedTarget.canonical, raw });
          }
          const spans = extractQuoteSpans(raw, 1, terms, 1);
          evidence.push({
            sourceKind: isIndexableDocPath(resolvedTarget.canonical) ? "docs" : "code",
            path: token,
            ...(spans[0] ? { lines: `L${spans[0].startLine}..L${spans[0].endLine}` } : {}),
            excerpt: spans[0]?.quote ?? raw.slice(0, 200),
            ...(isIndexableDocPath(resolvedTarget.canonical) ? { source_url: extractFrontmatterSourceUrl(raw) } : {}),
          });
        }
      }
    }

    // 2b. Unbackticked workspace code file paths & deterministic symbol verification against canonical code files
    const proseWithoutUrls = claim
      .replace(/https?:\/\/[^\s)]+/gi, " ")
      .replace(/\[[^\]]+\]\([^)\s]+\)/g, " ");
    for (const m of proseWithoutUrls.matchAll(BARE_CODE_PATH_RE)) {
      const fp = m[1]!;
      if (checkedPaths.has(fp)) continue;
      checkedPaths.add(fp);
      checkedTokens.push(fp);
      const resolvedTarget = resolveWorkspacePath(fp);
      if (resolvedTarget.status === "escaped") {
        checks.push({ kind: "repo_path", target: fp, ok: false, detail: `Path escapes workspace root: ${fp}` });
        continue;
      }
      const ok = resolvedTarget.status === "ok";
      checks.push({
        kind: "repo_path",
        target: fp,
        ok,
        detail: ok ? `Repo path exists: ${fp}` : `Repo path not found: ${fp}`,
      });
      if (ok && statSync(resolvedTarget.canonical).isFile() && statSync(resolvedTarget.canonical).size <= 512 * 1024) {
        const raw = readFileSync(resolvedTarget.canonical, "utf8");
        if (!resolvedCodeFiles.some(f => f.canonical === resolvedTarget.canonical)) {
          resolvedCodeFiles.push({ path: fp, canonical: resolvedTarget.canonical, raw });
        }
        const spans = extractQuoteSpans(raw, 1, terms, 1);
        evidence.push({
          sourceKind: "code",
          path: fp,
          ...(spans[0] ? { lines: `L${spans[0].startLine}..L${spans[0].endLine}` } : {}),
          excerpt: spans[0]?.quote ?? raw.slice(0, 200),
        });
      }
    }

    if (resolvedCodeFiles.length > 0) {
      let symbolScanText = proseWithoutUrls;
      for (const p of checkedPaths) symbolScanText = symbolScanText.split(p).join(" ");
      for (const tok of checkedTokens) symbolScanText = symbolScanText.split(tok).join(" ");

      const candidateSymbols: Array<{ target: string; parts: string[] }> = [];
      const seenCandidateTargets = new Set<string>();
      const coveredParts = new Set<string>(checkedSymbolTargets);

      for (const m of symbolScanText.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)+)\b/g)) {
        const chain = m[1]!;
        const parts = chain.split(".");
        const tail = parts[parts.length - 1]!.toLowerCase();
        if (NON_SYMBOL_DOT_SEGMENTS.has(tail)) continue;
        if (seenCandidateTargets.has(chain)) continue;
        seenCandidateTargets.add(chain);
        candidateSymbols.push({ target: chain, parts });
        for (const part of parts) coveredParts.add(part);
      }

      for (const m of symbolScanText.matchAll(/`([A-Za-z_$][A-Za-z0-9_$]{1,80})`/g)) {
        const ident = m[1]!;
        if (coveredParts.has(ident) || seenCandidateTargets.has(ident) || manifests.has(ident.toLowerCase())) continue;
        seenCandidateTargets.add(ident);
        coveredParts.add(ident);
        candidateSymbols.push({ target: ident, parts: [ident] });
      }

      for (const m of symbolScanText.matchAll(/\b([a-z][a-z0-9]*[A-Z][A-Za-z0-9]*|[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+)\b/g)) {
        const ident = m[1]!;
        if (coveredParts.has(ident) || seenCandidateTargets.has(ident) || manifests.has(ident.toLowerCase())) continue;
        seenCandidateTargets.add(ident);
        coveredParts.add(ident);
        candidateSymbols.push({ target: ident, parts: [ident] });
      }

      const verifiedSymbolTerms: string[] = [];
      for (const sym of candidateSymbols) {
        const matchingFile = resolvedCodeFiles.find(file =>
          sym.parts.every(part => sourceContainsIdentifier(file.raw, part)),
        ) ?? (sym.parts.every(part => resolvedCodeFiles.some(file => sourceContainsIdentifier(file.raw, part)))
          ? resolvedCodeFiles[0]
          : undefined);
        const ok = Boolean(matchingFile);
        const symCheck: DeterministicClaimCheck = {
          kind: "symbol",
          target: sym.target,
          ok,
          detail: ok
            ? `Symbol ${sym.target} verified in ${matchingFile!.path}`
            : `Symbol ${sym.target} not found in ${resolvedCodeFiles.map(f => f.path).join(", ")}`,
        };
        checks.push(symCheck);
        codeSymbolChecks.push(symCheck);
        if (ok) {
          checkedTokens.push(sym.target);
          verifiedSymbolTerms.push(...sym.parts.map(p => p.toLowerCase()));
        }
      }

      if (verifiedSymbolTerms.length > 0) {
        for (const file of resolvedCodeFiles) {
          const spans = extractQuoteSpans(file.raw, 1, verifiedSymbolTerms, 2);
          for (const span of spans) {
            const linesTag = `L${span.startLine}..L${span.endLine}`;
            if (!evidence.some(e => e.sourceKind === "code" && e.path === file.path && e.lines === linesTag)) {
              evidence.push({
                sourceKind: "code",
                path: file.path,
                lines: linesTag,
                excerpt: span.quote,
              });
            }
          }
        }
      }
    }

    // 3. Manifest package/crate version checks
    for (const m of claim.matchAll(/`?(@?[A-Za-z0-9_/-]{2,60})`?\s*(?:=|==|@|v|\s+version\s+|\s+)\s*["'`]?v?(\d+\.\d+(?:\.\d+)?(?:-[A-Za-z0-9.-]+)?)["'`]?/g)) {
      const pkgName = m[1]!.toLowerCase();
      const claimedVer = m[2]!;
      const actualList = manifests.get(pkgName);
      if (!actualList || actualList.length === 0) continue;
      checkedTokens.push(m[0]!);
      const matched = actualList.some(a => versionsMatch(a.version, claimedVer));
      checks.push({
        kind: "package_version",
        target: `${m[1]}@${claimedVer}`,
        ok: matched,
        detail: matched
          ? `Version ${claimedVer} matches ${actualList[0]!.source}`
          : `Version mismatch for ${m[1]}: claimed ${claimedVer}, actual ${actualList.map(a => `${a.version} (${a.source})`).join(", ")}`,
      });
    }

    // Determine whether deterministic checks already completely settle this claim.
    const failedDeterministic = checks.filter(c => !c.ok);
    const passedDeterministic = checks.filter(c => c.ok);
    let residual = claim;
    for (const tok of checkedTokens) residual = residual.split(tok).join(" ");
    const glueWords = new Set([
      "the", "a", "an", "and", "or", "in", "of", "at", "to", "for", "with", "on", "is", "are",
      "exists", "exist", "present", "defined", "defines", "exports", "export", "calls", "call",
      "function", "method", "class", "type", "interface", "file", "path", "symbol",
      "version", "uses", "use", "documents", "document", "links", "link", "section", "heading",
      "package", "crate", "dependency", "module", "has", "contains",
    ]);
    const uncheckedWords = residual
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(w => w.length >= 2 && !glueWords.has(w));
    const deterministicallyResolved = failedDeterministic.length > 0
      || (passedDeterministic.length > 0 && uncheckedWords.length === 0);

    // 4. Gather docs + .cache/web/ evidence only when semantic grounding is still needed.
    if (!deterministicallyResolved) {
      if (args.includeWebCache !== false) {
        evidence.push(...searchWebCacheEvidence(projectRoot, cwd, terms));
      }
      try {
        const dm = await runDocsMatrix({ query: claim, cwd, scope: args.scope, limit: 3, detectContradictions: false, signal: args.signal, callNative }, ctx);
        for (const hit of dm.questions[0]?.hits ?? []) {
          if (!evidence.some(e => e.path === hit.path && e.selector === hit.selector)) {
            evidence.push({
              sourceKind: "docs",
              path: hit.path,
              selector: hit.selector,
              lines: hit.lines,
              excerpt: hit.quoteSpans.map(q => q.quote).join(" "),
              ...(hit.sourceUrl ? { source_url: hit.sourceUrl } : {}),
            });
          }
        }
      } catch {}
    }

    // Determine verdict: deterministic failures immediately mark contradicted; otherwise consult cached S1 if available.
    let status: VerifiedClaimOutcome["status"] = "unverified";
    let confidence = 0.5;

    if (failedDeterministic.length > 0) {
      status = "contradicted";
      confidence = 0.99;
      notes.push(...failedDeterministic.map(f => f.detail));
    } else if (passedDeterministic.length > 0 && uncheckedWords.length === 0) {
      const verifiedCodeClaim = resolvedCodeFiles.length > 0 && codeSymbolChecks.length > 0 && codeSymbolChecks.every(c => c.ok);
      status = "verified";
      confidence = verifiedCodeClaim ? 0.92 : 0.9;
    } else if (args.s1Ground && evidence.length > 0) {
      try {
        const g = await args.s1Ground({ claim, evidence });
        status = g.status;
        confidence = g.confidence;
        if (g.reason) notes.push(g.reason);
      } catch {}
    } else if (openRouterKey && process.env.PI_OFFLINE !== "1" && evidence.length > 0) {
      const g = await callS1ClaimGrounding(openRouterKey, claim, evidence, args.signal, args.fetchImpl);
      if (g) {
        status = g.status;
        confidence = g.confidence;
      }
    }

    // Behavioral negation/polarity guard
    if (failedDeterministic.length === 0 && uncheckedWords.length > 0) {
      const behavioralVerbRe = /\b(?:rejects?|holds?|forbids?|requires?|throws?|blocks?|allows?|enforces?|prevents?|refuses?|disallows?|denies?|guards?)\b/i;
      const claimNegationRe = /\b(?:never|not|no\s+longer|doesn't|does\s+not|don't|do\s+not|cannot|can't|without|won't|will\s+not)\b/i;
      const opposingNegationRe = /\b(?:never|not|no\s+longer|removed|without|cannot|can't|doesn't|does\s+not|don't|do\s+not|won't|will\s+not|disabled|dropped)\b/i;
      if (behavioralVerbRe.test(claim)) {
        const claimIsNegated = claimNegationRe.test(claim);
        const contentTokens = uncheckedWords.filter(w => w.length >= 4 && !behavioralVerbRe.test(w));
        const relevantEvidence = evidence.filter(ev => {
          const lower = ev.excerpt.toLowerCase();
          if (contentTokens.length === 0) return true;
          return contentTokens.some(tok => lower.includes(tok));
        });
        const opposingExcerpt = !claimIsNegated
          ? relevantEvidence.find(ev => opposingNegationRe.test(ev.excerpt))
          : undefined;
        if (opposingExcerpt) {
          status = "contradicted";
          confidence = Math.max(confidence, 0.85);
          notes.push(`Opposing negation in matched evidence (${opposingExcerpt.path}): ${opposingExcerpt.excerpt.replace(/\s+/g, " ").trim().slice(0, 140)}`);
        } else if (status === "verified" && confidence <= 0.75) {
          status = "unverified";
          notes.push(`Behavioral claim lacks deterministic AST/section proof; confidence ${confidence.toFixed(2)} <= 0.75 downgraded from verified to unverified.`);
        }
      }
    }

    if (status === "unverified" && passedDeterministic.length > 0 && failedDeterministic.length === 0 && uncheckedWords.length > 0) {
      notes.push(`Deterministic checks passed, but claim contains unchecked prose (${uncheckedWords.slice(0, 6).join(", ")}); requires semantic grounding.`);
    }
    results.push({ claim, status, confidence, deterministicChecks: checks, evidence, notes });
  }

  return {
    ok: true,
    results,
    summary: {
      total: results.length,
      verified: results.filter(r => r.status === "verified").length,
      contradicted: results.filter(r => r.status === "contradicted").length,
      unverified: results.filter(r => r.status === "unverified").length,
    },
  };
}
