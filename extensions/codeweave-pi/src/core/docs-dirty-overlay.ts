// Shared dirty-doc working-tree overlay, Git porcelain-z parser, and fence-aware Markdown heading scanner.
// Breaks the circular dependency between qmd-docs-search.ts and epistemic-verify.ts.
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { promisify } from "node:util";

import {
  extractFrontmatterSourceUrl,
  isIndexableDocPath,
  isMarkdownDocPath,
  sha256Hex,
  slugifyMarkdownHeading,
} from "./docs-primitives.ts";
import { normalizeToLF, splitLogicalLines, stripBom } from "./text-normalize.ts";

const execFileP = promisify(execFile);

export interface DirtyDocSection {
  docPath: string;
  selector: string;
  title: string;
  hierarchy: string;
  level: number;
  startLine: number;
  endLine: number;
  body: string;
  contentHash: string;
  authorityRole: string;
  current: boolean;
  sourceUrl?: string;
  dirty: true;
}

export interface QuoteSpan {
  startLine: number;
  endLine: number;
  quote: string;
}

export interface ScannedMarkdownHeading {
  line: number;
  level: number;
  title: string;
  slug: string;
}

/** Parse `git status --porcelain=v1 -z` stdout into existing workspace-relative POSIX paths (skipping deleted entries). */
export function parseGitPorcelainZPaths(stdout: string, root: string): string[] {
  const out: string[] = [];
  const entries = String(stdout ?? "").split("\0");
  for (let i = 0; i < entries.length; i++) {
    const rec = entries[i];
    if (!rec || rec.length < 4) continue;
    const xy = rec.slice(0, 2);
    const file = rec.slice(3).replace(/\\/g, "/");
    if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") i++;
    if (xy.includes("D")) continue;
    if (file && existsSync(resolve(root, file))) {
      out.push(file);
    }
  }
  return out;
}

export async function listDirtyDocPaths(root: string): Promise<string[]> {
  try {
    const { stdout } = await execFileP(
      "git",
      ["-c", "core.quotePath=false", "status", "--porcelain=v1", "-z", "-uall"],
      { cwd: root, timeout: 3_000, maxBuffer: 2 * 1024 * 1024 },
    );
    const files = parseGitPorcelainZPaths(String(stdout ?? ""), root).filter(isIndexableDocPath);
    return [...new Set(files)].sort();
  } catch {
    return [];
  }
}

export async function collectTouchedFilesFromGit(cwd: string): Promise<string[]> {
  const files = new Set<string>();
  try {
    const { stdout } = await execFileP(
      "git",
      ["-c", "core.quotePath=false", "diff", "--name-only", "HEAD"],
      { cwd, timeout: 4_000, maxBuffer: 2 * 1024 * 1024 },
    );
    for (const line of String(stdout ?? "").split(/\r?\n/)) {
      const rel = line.trim().replace(/\\/g, "/");
      if (rel && existsSync(resolve(cwd, rel))) files.add(rel);
    }
  } catch {}
  try {
    const { stdout } = await execFileP(
      "git",
      ["-c", "core.quotePath=false", "status", "--porcelain=v1", "-z", "-uall"],
      { cwd, timeout: 4_000, maxBuffer: 2 * 1024 * 1024 },
    );
    for (const rel of parseGitPorcelainZPaths(String(stdout ?? ""), cwd)) {
      files.add(rel);
    }
  } catch {}
  return [...files].sort();
}

/** Fence-aware (``` / ~~~) ATX heading scanner shared by dirty section parsing and anchor checks. */
export function scanMarkdownHeadings(lines: string[]): ScannedMarkdownHeading[] {
  const headings: ScannedMarkdownHeading[] = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^(#{1,6})\s+(.+?)(?:\s+#+\s*)?$/.exec(line);
    if (m) {
      const title = m[2]!.trim();
      headings.push({ line: i + 1, level: m[1]!.length, title, slug: slugifyMarkdownHeading(title) });
    }
  }
  return headings;
}

export function collectMarkdownHeadingSlugs(filePath: string): Set<string> {
  const slugs = new Set<string>();
  try {
    const raw = readFileSync(filePath, "utf8");
    const lines = normalizeToLF(stripBom(raw).text).split("\n");
    for (const h of scanMarkdownHeadings(lines)) {
      slugs.add(h.slug);
    }
  } catch {}
  return slugs;
}

export function classifyAuthorityFromPathAndFrontmatter(
  docPath: string,
  content: string,
): { authorityRole: string; current: boolean } {
  const lower = docPath.toLowerCase();
  const fmMatch = content.match(/^(?:<!--\s*\r?\n)?---\r?\n([\s\S]*?)\r?\n---/);
  const fm = fmMatch?.[1]?.toLowerCase() ?? "";
  if (/\bstatus\s*:\s*(?:superseded|deprecated|historical|archived|retired)\b/.test(fm)) {
    return { authorityRole: "historical", current: false };
  }
  if (/\bstatus\s*:\s*(?:active|current|accepted|normative)\b/.test(fm)) {
    return { authorityRole: "current_normative", current: true };
  }
  if (/(?:^|\/)(?:archive|deprecated|superseded|legacy|fixtures?|plans?)\//.test(lower)) {
    return { authorityRole: "historical_plan", current: false };
  }
  if (/(?:^|\/)(?:adr|adrs|docs|agents\.md|contributing\.md|readme\.md|contract\.md)/i.test(lower)) {
    return { authorityRole: "current_normative", current: true };
  }
  return { authorityRole: "reference", current: true };
}

/** Parse a dirty .md/.mdx/.txt file on disk into exact line-numbered sections. */
export function parseDirtyDocSections(docPath: string, rawContent: string): DirtyDocSection[] {
  const { text } = stripBom(rawContent);
  const normalized = normalizeToLF(text);
  const { lines } = splitLogicalLines(normalized);
  const sourceUrl = extractFrontmatterSourceUrl(normalized);
  const { authorityRole, current } = classifyAuthorityFromPathAndFrontmatter(docPath, normalized);

  if (!isMarkdownDocPath(docPath)) {
    const body = normalized;
    return [{
      docPath,
      selector: `${docPath}:1..${Math.max(1, lines.length)}`,
      title: docPath.split("/").pop() ?? docPath,
      hierarchy: docPath,
      level: 1,
      startLine: 1,
      endLine: Math.max(1, lines.length),
      body,
      contentHash: sha256Hex(body),
      authorityRole,
      current,
      sourceUrl,
      dirty: true,
    }];
  }

  const headings = scanMarkdownHeadings(lines);
  if (headings.length === 0) {
    return [{
      docPath,
      selector: `${docPath}:1..${Math.max(1, lines.length)}`,
      title: docPath.split("/").pop() ?? docPath,
      hierarchy: docPath,
      level: 1,
      startLine: 1,
      endLine: Math.max(1, lines.length),
      body: normalized,
      contentHash: sha256Hex(normalized),
      authorityRole,
      current,
      sourceUrl,
      dirty: true,
    }];
  }

  const stack: Array<{ level: number; slug: string; title: string }> = [];
  const sections: DirtyDocSection[] = [];
  for (let idx = 0; idx < headings.length; idx++) {
    const h = headings[idx]!;
    while (stack.length > 0 && stack[stack.length - 1]!.level >= h.level) stack.pop();
    stack.push({ level: h.level, slug: h.slug, title: h.title });
    const startLine = h.line;
    let endLine = lines.length;
    for (let next = idx + 1; next < headings.length; next++) {
      if (headings[next]!.level <= h.level) {
        endLine = headings[next]!.line - 1;
        break;
      }
    }
    const body = lines.slice(startLine - 1, endLine).join("\n");
    const slugPath = stack.map(s => s.slug).join("/");
    const hierarchy = stack.map(s => s.title).join(" > ");
    sections.push({
      docPath,
      selector: `${docPath}::${slugPath}#${h.level}`,
      title: h.title,
      hierarchy,
      level: h.level,
      startLine,
      endLine,
      body,
      contentHash: sha256Hex(body),
      authorityRole,
      current,
      sourceUrl,
      dirty: true,
    });
  }
  return sections;
}

export function extractQuoteSpans(body: string, sectionStartLine: number, terms: string[], maxSpans = 2): QuoteSpan[] {
  const lines = normalizeToLF(body).split("\n");
  const scored: Array<{ idx: number; score: number }> = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed || /^#{1,6}\s/.test(trimmed) || /^---+$/.test(trimmed)) continue;
    const lower = trimmed.toLowerCase();
    let score = 0;
    for (const term of terms) {
      if (lower.includes(term)) score += 2;
    }
    if (/\b(?:must|never|always|required|forbidden|default|limit|cap|max|min|prohibited|only)\b/i.test(trimmed)) {
      score += 1;
    }
    if (score > 0) scored.push({ idx: i, score });
  }
  scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
  const picked: QuoteSpan[] = [];
  const used = new Set<number>();
  for (const item of scored) {
    if (picked.length >= maxSpans) break;
    if (used.has(item.idx)) continue;
    const start = Math.max(0, item.idx);
    const end = Math.min(lines.length - 1, item.idx + 1);
    for (let k = start; k <= end; k++) used.add(k);
    picked.push({
      startLine: sectionStartLine + start,
      endLine: sectionStartLine + end,
      quote: lines.slice(start, end + 1).map(l => l.trim()).filter(Boolean).join(" "),
    });
  }
  if (picked.length === 0) {
    const firstNonEmpty = lines.findIndex(l => l.trim() && !/^#{1,6}\s/.test(l.trim()));
    if (firstNonEmpty >= 0) {
      picked.push({
        startLine: sectionStartLine + firstNonEmpty,
        endLine: sectionStartLine + firstNonEmpty,
        quote: lines[firstNonEmpty]!.trim(),
      });
    }
  }
  return picked;
}
