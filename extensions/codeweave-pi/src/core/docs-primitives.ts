// Shared leaf primitives for owned docs search, admission, projection, and epistemic verification.
// Zero dependencies on docs-engine, qmd-docs-search, or epistemic-verify (acyclic root).
import { createHash } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

import { isSectionSelectorChunk } from "./docs-section-ref.ts";

export const DOCS_ENGINE_FORMAT = "pi-docs-sections-v5";
export const DOCS_PREAMBLE_SELECTOR = "@preamble";
export const DOCS_FILE_EXT_RE = /\.(?:md|mdx|txt)$/i;
export const GIANT_DOCS_MAX_FILES = 2_000;
export const GIANT_DOCS_MAX_BYTES = 32 * 1024 * 1024;
export const AUTO_NARROWED_PRIORITY_NOTE = "Auto-indexed priority docs; pass scope:'subdir' for other folders";
export const EXACT_TITLE_PRIOR = 0.55;

export const DOCS_NOISE_DIR_NAMES = new Set([
  "node_modules", ".git", "target", "dist", "build", ".venv", "venv",
  "__pycache__", "vendor", ".t3", ".herdr", ".cache", "fixtures",
]);

export const DOCS_STOP_WORDS = new Set([
  "about", "after", "again", "against", "also", "and", "answering", "are", "become", "before", "being", "between",
  "can", "could", "does", "during", "each", "for", "from", "have", "how", "into", "itself", "next", "that", "the",
  "their", "then", "there", "these", "they", "this", "those", "through", "under", "what", "when", "where", "which",
  "while", "who", "why", "with", "without", "would",
]);

export const DOCS_NOISE_STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "are", "was", "were",
  "not", "how", "why", "what", "when", "where", "who", "can", "does", "into",
  "about", "over", "under", "have", "has", "had", "will", "should", "could",
]);

const MATRIX_QUERY_STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "what", "how", "does", "are",
  "from", "into", "about", "should", "must", "can",
]);

export function isIndexableDocPath(path: string): boolean {
  return DOCS_FILE_EXT_RE.test(path);
}

export function isMarkdownDocPath(path: string): boolean {
  return /\.mdx?$/i.test(path);
}

export function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Check whether a path stays inside `root` without escaping via `..`. */
export function isPathInside(root: string, value: string): boolean {
  const rel = relative(root, value);
  return rel === "" || (rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !isAbsolute(rel));
}

/** Check whether `docsRoot` explicitly targets `.cache/web` (or a subdirectory of `.cache/web`). */
export function isWebCacheScope(ownerRoot: string, docsRoot: string): boolean {
  const rel = relative(ownerRoot, docsRoot).replace(/\\/g, "/");
  return rel === ".cache/web" || rel.startsWith(".cache/web/");
}

export function canonicalDirectory(path: string): string {
  const canonical = realpathSync(resolve(path));
  if (!statSync(canonical).isDirectory()) throw new Error("Docs scope must be a directory");
  return canonical;
}

export function safeRealpathOrResolve(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Verify that an existing path's realpath stays contained inside `canonicalRoot` (symlink-safe). */
export function isContainedRealPath(
  canonicalRoot: string,
  absCandidate: string,
): { ok: true; canonical: string } | { ok: false } {
  try {
    const realTarget = realpathSync(absCandidate);
    if (!isPathInside(canonicalRoot, realTarget)) return { ok: false };
    return { ok: true, canonical: realTarget };
  } catch {
    return { ok: false };
  }
}

/** Resolve a workspace-relative path against `cwd` / `projectRoot`, refusing lexical and symlink escapes. */
export function resolveContainedWorkspacePath(
  canonicalProjectRoot: string,
  cwd: string,
  projectRoot: string,
  rawPath: string,
): { status: "ok"; canonical: string } | { status: "escaped" } | { status: "missing" } {
  const candidates = [resolve(cwd, rawPath), resolve(projectRoot, rawPath)];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      const contained = isContainedRealPath(canonicalProjectRoot, candidate);
      return contained.ok ? { status: "ok", canonical: contained.canonical } : { status: "escaped" };
    }
    if (!isPathInside(canonicalProjectRoot, candidate)) {
      return { status: "escaped" };
    }
  }
  return { status: "missing" };
}

export function isNoiseDocPath(relPath: string, allowFixtures = false): boolean {
  const parts = relPath.replace(/\\/g, "/").split("/").filter(Boolean);
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = parts[i]!;
    if (allowFixtures && seg === "fixtures") continue;
    if (DOCS_NOISE_DIR_NAMES.has(seg)) return true;
  }
  return false;
}

function compileSingleGlobRegex(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
  let re = "^";
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i]!;
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 3;
        } else {
          re += ".*";
          i += 2;
        }
      } else {
        re += "[^/]*";
        i++;
      }
    } else if (ch === "?") {
      re += "[^/]";
      i++;
    } else if (ch === "{") {
      const end = normalized.indexOf("}", i + 1);
      if (end !== -1) {
        const alts = normalized.slice(i + 1, end).split(",").map(s => s.replace(/[.+^$|()\\[\]{}]/g, "\\$&"));
        re += `(?:${alts.join("|")})`;
        i = end + 1;
      } else {
        re += "\\{";
        i++;
      }
    } else if (ch === "[") {
      const end = normalized.indexOf("]", i + 1);
      if (end !== -1) {
        let cls = normalized.slice(i + 1, end);
        if (cls.startsWith("!")) cls = "^" + cls.slice(1);
        re += `[${cls}]`;
        i = end + 1;
      } else {
        re += "\\[";
        i++;
      }
    } else if (/[.+^$|()\\]/.test(ch)) {
      re += "\\" + ch;
      i++;
    } else {
      re += ch;
      i++;
    }
  }
  re += "$";
  return new RegExp(re);
}

function splitTopLevelGlobClauses(pattern: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let braceDepth = 0;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "{") braceDepth++;
    else if (ch === "}" && braceDepth > 0) braceDepth--;
    else if (ch === "," && braceDepth === 0) {
      if (cur.trim()) parts.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

/** Zero-dependency glob matcher supporting `*`, `**`, `?`, `{a,b}`, `[abc]`, dotfiles, and `!prefix/**` exclusions. */
export function compileGlobPattern(pattern: string): (candidate: string) => boolean {
  const clauses = splitTopLevelGlobClauses(pattern);
  if (clauses.length === 0) return () => true;
  const includes: RegExp[] = [];
  const excludes: RegExp[] = [];
  for (const clause of clauses) {
    if (clause.startsWith("!") && clause.length > 1) {
      excludes.push(compileSingleGlobRegex(clause.slice(1).trim()));
    } else {
      includes.push(compileSingleGlobRegex(clause));
    }
  }
  return (candidate: string) => {
    const norm = candidate.replace(/\\/g, "/").replace(/^\.\//, "");
    if (excludes.some(re => re.test(norm))) return false;
    if (includes.length > 0 && !includes.some(re => re.test(norm))) return false;
    return true;
  };
}

export function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Extract `source`, `url`, `sourceUrl`, or `source_url` from leading YAML frontmatter (plain or HTML-commented). */
export function extractFrontmatterSourceUrl(markdown: string): string | undefined {
  const cleaned = markdown.replace(/^\uFEFF/, "");
  const match = cleaned.match(/^(?:<!--\s*\r?\n)?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n\s*-->)?/);
  if (!match) return undefined;
  const block = match[1] ?? "";
  for (const line of block.split(/\r?\n/)) {
    const kv = line.match(/^\s*(sourceUrl|source_url|source|url)\s*:\s*(.+?)\s*$/i);
    if (!kv) continue;
    const key = kv[1]!.toLowerCase();
    let value = kv[2]!.trim();
    if ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1).trim();
    }
    if (!value) continue;
    if (key === "source" && !/^https?:\/\//i.test(value)) continue;
    return value;
  }
  return undefined;
}

export function slugifyMarkdownHeading(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/[`*_~]/g, "")
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-");
}

/** Standardize Markdown section selectors to `path::slug#level` while keeping `:1..N` line ranges single-colon. */
export function formatCanonicalDocsReadSelector(selector: string, docPath?: string): string {
  const raw = String(selector ?? "").trim();
  if (!raw) return raw;
  if (docPath) {
    if (raw.startsWith(`${docPath}::`)) return raw;
    if (raw.startsWith(`${docPath}:`)) {
      const rest = raw.slice(docPath.length + 1);
      if (isSectionSelectorChunk(rest)) return `${docPath}::${rest}`;
    }
    return raw;
  }
  const dblIdx = raw.lastIndexOf("::");
  if (dblIdx > 0 && isSectionSelectorChunk(raw.slice(dblIdx + 2))) return raw;
  const colonIdx = raw.lastIndexOf(":");
  if (colonIdx > 0) {
    const prefix = raw.slice(0, colonIdx);
    const rest = raw.slice(colonIdx + 1);
    if (!prefix.endsWith(":") && isSectionSelectorChunk(rest)) {
      return `${prefix}::${rest}`;
    }
  }
  return raw;
}

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

export function boundedReason(error: unknown): string {
  const value = String(error instanceof Error ? error.message : error).replace(/(?:ze_|sk-or-)[A-Za-z0-9_-]+/g, "<redacted>");
  return value.length > 180 ? `${value.slice(0, 177)}...` : value;
}

export interface DocStatusMetadata {
  status?: string;
  superseded: boolean;
  supersededBy?: string;
  nonCurrentRole?: "superseded" | "deprecated" | "historical";
}

function cleanStatusTarget(raw: string): string | undefined {
  let cleaned = raw.trim();
  // Unwrap markdown link `[ADR-047](./ADR-047.md)` -> `ADR-047`
  const mdLink = /^\[([^\]]+)\]\(([^)]+)\)/.exec(cleaned);
  if (mdLink) cleaned = (mdLink[1] || mdLink[2] || "").trim();
  cleaned = cleaned
    .replace(/^[`"'\s*(]+/, "")
    .replace(/[`"'\s*),.;:*]+$/, "")
    .trim();
  return cleaned.length > 0 && cleaned.length <= 160 ? cleaned : undefined;
}

/**
 * Extract document-level status & supersession metadata from YAML frontmatter and/or
 * Markdown header metadata lines (e.g. `status: Superseded by ADR-047`, `**Status:** Superseded by ...`,
 * `> Status: Deprecated`, `superseded_by: docs/adr-047.md`).
 */
export function extractDocStatusMetadata(headText: string | undefined): DocStatusMetadata {
  if (!headText) return { superseded: false };
  const head = headText.slice(0, 1600);
  let status: string | undefined;
  let superseded = false;
  let supersededBy: string | undefined;
  let nonCurrentRole: "superseded" | "deprecated" | "historical" | undefined;

  const applyStatusValue = (val: string) => {
    const trimmed = val.replace(/^["'`*\s]+|["'`*\s]+$/g, "").trim();
    if (!trimmed) return;
    if (!status) status = trimmed;
    const supByMatch = /^superseded(?:\s+by\s+(.+))?$/i.exec(trimmed);
    if (supByMatch) {
      superseded = true;
      nonCurrentRole = "superseded";
      if (supByMatch[1] && !supersededBy) {
        supersededBy = cleanStatusTarget(supByMatch[1]);
      }
      return;
    }
    if (/^deprecated\b/i.test(trimmed)) {
      if (!nonCurrentRole) nonCurrentRole = "deprecated";
      return;
    }
    if (/^(?:historical|archived|retired|obsolete)\b/i.test(trimmed)) {
      if (!nonCurrentRole) nonCurrentRole = "historical";
    }
  };

  // 1. YAML frontmatter (`--- ... ---`, or optional README `<!--\n--- ... ---\n-->`)
  const fmMatch = /^(?:<!--\r?\n)?---\r?\n([\s\S]{1,1200}?)\r?\n---/.exec(head);
  if (fmMatch?.[1]) {
    const fm = fmMatch[1];
    const supByLine = /^\s*superseded_by\s*:\s*["']?([^\n"']+)["']?/im.exec(fm);
    if (supByLine?.[1]) {
      superseded = true;
      nonCurrentRole = "superseded";
      supersededBy = cleanStatusTarget(supByLine[1]);
    }
    const statusLine = /^\s*status\s*:\s*([^\n]+)/im.exec(fm);
    if (statusLine?.[1]) {
      applyStatusValue(statusLine[1]);
    }
  }

  // 2. Leading Markdown header metadata lines (before first `## ` heading, max 24 lines)
  const bodyStart = fmMatch ? fmMatch[0].length : 0;
  const headerLines = head.slice(bodyStart).split(/\r?\n/).slice(0, 24);
  for (const rawLine of headerLines) {
    const line = rawLine.trim();
    if (/^#{2,6}\s+/.test(line)) break;
    if (!line) continue;
    // Strip optional blockquote `>` or list bullet `-` / `*`
    const stripped = line.replace(/^(?:>\s*)+/, "").replace(/^[-*+]\s+/, "").trim();
    const mdSupBy = /^(?:\*\*|__)?superseded[\s_-]?by(?:\*\*|__)?\s*:\s*(?:\*\*|__)?(.+)$/i.exec(stripped);
    if (mdSupBy?.[1]) {
      superseded = true;
      nonCurrentRole = "superseded";
      if (!supersededBy) supersededBy = cleanStatusTarget(mdSupBy[1]);
      continue;
    }
    const mdStatus = /^(?:\*\*|__)?status(?:\*\*|__)?\s*:\s*(?:\*\*|__)?(.+)$/i.exec(stripped);
    if (mdStatus?.[1]) {
      applyStatusValue(mdStatus[1]);
    }
  }

  return {
    ...(status ? { status } : {}),
    superseded,
    ...(supersededBy ? { supersededBy } : {}),
    ...(nonCurrentRole ? { nonCurrentRole } : {}),
  };
}

export function authorityRole(path: string, headText?: string): string {
  if (headText) {
    const meta = extractDocStatusMetadata(headText);
    if (meta.superseded || meta.nonCurrentRole === "superseded") return "superseded";
    if (meta.nonCurrentRole === "deprecated") return "deprecated";
    if (meta.nonCurrentRole === "historical") return "historical";
  }
  if (
    path === "AGENTS.md"
    || /^docs\/(README|harness-doctrine|automatic-workflow|evidence|current-truth|setup|evaluation-workflow|ui-rendering|tool-operating-reference|management)\.md$/.test(path)
    || path.startsWith("docs/decisions/")
    || /^native\/[^/]+\/(ARCHITECTURE|README)\.md$/.test(path)
  ) {
    return "current_authority";
  }
  if (path.includes("/prompts/")) return "generated_or_prompt";
  if (path.startsWith("docs/plan/")) return "implementation_or_historical_plan";
  if (path.startsWith("skills/")) return "operator_runbook";
  return "supporting_documentation";
}

export function rolePrior(role: string): number {
  if (role === "current_authority") return 0.35;
  if (role === "operator_runbook") return 0.10;
  if (role === "superseded" || role === "deprecated" || role === "historical" || role === "historical_plan") return -0.35;
  if (role === "implementation_or_historical_plan") return -0.35;
  if (role === "generated_or_prompt") return -0.40;
  return 0;
}

export function normalizeTitle(value: string): string {
  return value.normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/\s+/g, " ");
}

export function titleRelevancePrior(query: string, title: string): number {
  const normalizedQuery = normalizeTitle(query);
  const normalizedTitle = normalizeTitle(title);
  if (!normalizedQuery || !normalizedTitle) return 0;
  if (normalizedQuery === normalizedTitle) return EXACT_TITLE_PRIOR;
  if (normalizedTitle.length >= 8 && normalizedQuery.includes(normalizedTitle)) return 0.08;
  const queryTermsSet = new Set(normalizedQuery.split(" ").filter(term => term.length > 2));
  const titleTerms = normalizedTitle.split(" ").filter(term => term.length > 2);
  const overlap = titleTerms.filter(term => queryTermsSet.has(term)).length;
  return overlap >= 2 && overlap / Math.max(1, titleTerms.length) >= 0.75 ? 0.05 : 0;
}

export function virtualSectionPath(docPath: string, selector: string): string {
  return `sections/${encodeURIComponent(docPath)}@${encodeURIComponent(selector)}.md`;
}

export interface DocFrontmatterSummary {
  status?: string;
  owns?: string;
  supersedes: string[];
  supersededBy: string[];
  amends: string[];
  related: string[];
  updated?: string;
}

function parseYamlFrontmatterScalar(raw: string): string {
  const t = raw.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1).trim();
  }
  return t;
}

/** Extract structured YAML frontmatter governance fields (`status`, `owns`, `supersedes`, `superseded_by`, `amends`, `related`, `updated`). */
export function extractDocFrontmatterSummary(rawText: string): DocFrontmatterSummary {
  const empty: DocFrontmatterSummary = { supersedes: [], supersededBy: [], amends: [], related: [] };
  if (!rawText) return empty;
  const cleaned = rawText.replace(/^\uFEFF/, "");
  const match = cleaned.match(/^(?:<!--\s*\r?\n)?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n\s*-->)?/);
  if (!match) return empty;
  const lines = (match[1] ?? "").split(/\r?\n/);
  const out: DocFrontmatterSummary = { supersedes: [], supersededBy: [], amends: [], related: [] };
  let activeList: "supersedes" | "supersededBy" | "amends" | "related" | undefined;
  const pushListVal = (bucket: string[], raw: string) => {
    const t = raw.trim();
    if (!t || t === "[]" || t === "null" || t === "~") return;
    if (t.startsWith("[") && t.endsWith("]")) {
      for (const part of t.slice(1, -1).split(",")) {
        const v = parseYamlFrontmatterScalar(part);
        if (v && !bucket.includes(v)) bucket.push(v);
      }
      return;
    }
    const v = parseYamlFrontmatterScalar(t);
    if (v && !bucket.includes(v)) bucket.push(v);
  };
  for (const rawLine of lines.slice(0, 120)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const listItem = /^\s+-\s+(.+?)\s*$/.exec(rawLine);
    if (listItem && activeList) {
      pushListVal(out[activeList], listItem[1]!);
      continue;
    }
    activeList = undefined;
    const kv = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(trimmed);
    if (!kv) continue;
    const key = kv[1]!.toLowerCase();
    const val = kv[2]!.trim();
    if (key === "status" && val) out.status = parseYamlFrontmatterScalar(val).toLowerCase();
    else if (key === "owns" && val) out.owns = parseYamlFrontmatterScalar(val);
    else if (key === "updated" && val) out.updated = parseYamlFrontmatterScalar(val);
    else if (key === "supersedes") {
      if (val) pushListVal(out.supersedes, val);
      else activeList = "supersedes";
    } else if (key === "superseded_by" || key === "supersededby") {
      if (val) pushListVal(out.supersededBy, val);
      else activeList = "supersededBy";
    } else if (key === "amends") {
      if (val) pushListVal(out.amends, val);
      else activeList = "amends";
    } else if (key === "related") {
      if (val) pushListVal(out.related, val);
      else activeList = "related";
    }
  }
  return out;
}

export function queryTerms(question: string): string[] {
  return [...new Set(
    question
      .toLowerCase()
      .split(/[^a-z0-9_.-]+/)
      .filter(t => t.length >= 2 && !MATRIX_QUERY_STOP_WORDS.has(t)),
  )];
}
