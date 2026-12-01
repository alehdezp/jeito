// Supplied Markdown & plain-text section projection with bounded FIFO cache and TOCTOU source-hash verification.
import { basename, resolve } from "node:path";

import type { AdmittedDocs, QmdDocsOptions } from "./docs-admission.ts";
import {
  authorityRole,
  boundedReason,
  DOCS_PREAMBLE_SELECTOR,
  extractFrontmatterSourceUrl,
  isMarkdownDocPath,
  sha256Hex,
  virtualSectionPath,
} from "./docs-primitives.ts";
import { callPiNav, type PiNavCaller } from "./pi-nav-native.ts";

const PROJECTION_CACHE_MAX_ENTRIES = 500;

export interface NativeSection {
  selector: string;
  title: string;
  level: number;
  parent?: string;
  children?: string[];
  headingStartByte: number;
  headingEndByte: number;
  headingStartLine: number;
  headingEndLine: number;
  ownEndByte: number;
  ownEndLine: number;
  subtreeEndByte: number;
  subtreeEndLine: number;
}

export interface ProjectedSection {
  virtualPath: string;
  selector: string;
  docPath: string;
  title: string;
  hierarchy: string;
  level: number;
  parent?: string;
  startLine: number;
  endLine: number;
  sourceHash: string;
  body: string;
  retrievalText: string;
  retrievalHash: string;
  authorityRole: string;
  sourceUrl?: string;
}

export interface CurrentProjection {
  sections: Map<string, ProjectedSection>;
  error?: string;
}

const projectedMarkdownCache = new Map<string, {
  docPath: string;
  sourceHash: string;
  sections: Map<string, ProjectedSection>;
}>();

export function clearProjectedMarkdownCache(): void {
  projectedMarkdownCache.clear();
}

export function cacheProjectedSections(
  absolute: string,
  docPath: string,
  sourceHash: string,
  sections: Map<string, ProjectedSection>,
): void {
  if (projectedMarkdownCache.size >= PROJECTION_CACHE_MAX_ENTRIES) {
    const oldest = projectedMarkdownCache.keys().next().value;
    if (oldest !== undefined) projectedMarkdownCache.delete(oldest);
  }
  projectedMarkdownCache.set(absolute, { docPath, sourceHash, sections });
}

export async function currentProjection(
  admitted: AdmittedDocs,
  options: QmdDocsOptions,
  docPath: string,
): Promise<CurrentProjection> {
  try {
    if (!admitted.admitted.has(docPath)) throw new Error(`Document is outside the admitted docs scope: ${docPath}`);
    const absolute = resolve(admitted.docsRoot, docPath);
    const bytes = Buffer.from(admitted.filesystem.readFileSync(absolute, "utf8") as string, "utf8");
    const sourceHash = sha256Hex(bytes);
    if (!options.callNative) {
      const cached = projectedMarkdownCache.get(absolute);
      if (cached && cached.docPath === docPath && cached.sourceHash === sourceHash) {
        return { sections: cached.sections };
      }
    }
    const sections = await projectMarkdown(admitted, docPath, bytes, sourceHash, options.callNative ?? callPiNav, options.signal);
    if (sha256Hex(admitted.filesystem.readFileSync(absolute, "utf8") as string) !== sourceHash) {
      throw new Error(`Markdown changed while projecting docs sections: ${docPath}`);
    }
    const sectionMap = new Map(sections.map(section => [section.selector, section]));
    if (!options.callNative) {
      cacheProjectedSections(absolute, docPath, sourceHash, sectionMap);
    }
    return { sections: sectionMap };
  } catch (error) {
    return { sections: new Map(), error: boundedReason(error) };
  }
}

export function projectPlainTextSections(
  docPath: string,
  text: string,
  sourceHash: string,
  sourceUrl: string | undefined,
): ProjectedSection[] {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  if (!normalized.trim()) return [];
  const rawLines = normalized.split("\n");
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();
  if (rawLines.length === 0) return [];
  const paragraphs: Array<{ start: number; end: number }> = [];
  let pStart: number | undefined;
  let pEnd = 0;
  for (let i = 0; i < rawLines.length; i++) {
    const lineNo = i + 1;
    if (rawLines[i]!.trim()) {
      if (pStart === undefined) pStart = lineNo;
      pEnd = lineNo;
    } else if (pStart !== undefined) {
      paragraphs.push({ start: pStart, end: pEnd });
      pStart = undefined;
    }
  }
  if (pStart !== undefined) paragraphs.push({ start: pStart, end: pEnd });
  if (paragraphs.length === 0) return [];

  const SOFT_TARGET = 40;
  const HARD_MAX = 60;
  const chunks: Array<{ start: number; end: number }> = [];
  let curStart: number | undefined;
  let curEnd = 0;
  const flush = () => {
    if (curStart !== undefined) {
      chunks.push({ start: curStart, end: curEnd });
      curStart = undefined;
    }
  };
  for (const para of paragraphs) {
    const paraLen = para.end - para.start + 1;
    if (paraLen > HARD_MAX) {
      flush();
      for (let s = para.start; s <= para.end; s += HARD_MAX) {
        chunks.push({ start: s, end: Math.min(para.end, s + HARD_MAX - 1) });
      }
      continue;
    }
    if (curStart === undefined) {
      curStart = para.start;
      curEnd = para.end;
      continue;
    }
    const mergedLen = para.end - curStart + 1;
    const curLen = curEnd - curStart + 1;
    if (mergedLen > HARD_MAX || (curLen >= SOFT_TARGET && mergedLen > SOFT_TARGET + 10)) {
      flush();
      curStart = para.start;
      curEnd = para.end;
    } else {
      curEnd = para.end;
    }
  }
  flush();

  const fileLabel = basename(docPath);
  return chunks.map(chunk => {
    const slice = rawLines.slice(chunk.start - 1, chunk.end);
    const body = slice.join("\n");
    const firstNonEmpty = slice.find(l => l.trim())?.trim().replace(/^[#>*\-\s]+/, "").replace(/\s+/g, " ") ?? "";
    const title = firstNonEmpty
      ? (firstNonEmpty.length > 72 ? `${firstNonEmpty.slice(0, 71)}…` : firstNonEmpty)
      : `${fileLabel} (L${chunk.start}..${chunk.end})`;
    const selector = `@lines-${chunk.start}..${chunk.end}`;
    return makeProjected(docPath, selector, title, 0, undefined, chunk.start, chunk.end, body, sourceHash, [fileLabel, title], sourceUrl, text);
  });
}

export async function projectMarkdown(
  admitted: AdmittedDocs,
  docPath: string,
  bytes: Buffer,
  sourceHash: string,
  callNative: PiNavCaller,
  signal?: AbortSignal,
): Promise<ProjectedSection[]> {
  const text = bytes.toString("utf8");
  const sourceUrl = extractFrontmatterSourceUrl(text);
  if (!isMarkdownDocPath(docPath)) {
    return projectPlainTextSections(docPath, text, sourceHash, sourceUrl);
  }
  const output = await callNative({
    root: admitted.ownerRoot,
    operation: "pi_nav_read",
    args: { path: docPath, markdownStructure: true, includeSections: true, capturedSource: { text } },
    timeoutMs: 10_000,
    signal,
  });
  const data = (output.structured.data ?? {}) as any;
  const file = data?.files?.[0];
  if (data?.basis !== "supplied") throw new Error(`Markdown projection did not accept admitted supplied source: ${docPath}`);
  if (String(data?.suppliedSourceHash ?? "").toLowerCase() !== sourceHash) throw new Error(`Markdown changed while projecting docs sections: ${docPath}`);
  if (file?.sourceHash !== undefined) throw new Error(`Supplied Markdown projection must not mint current source authority: ${docPath}`);
  const sections: NativeSection[] = Array.isArray(file?.sections) ? file.sections : [];
  if (sections.length === 0) {
    const totalLines = text.split("\n").length;
    if (totalLines > 60) {
      return projectPlainTextSections(docPath, text, sourceHash, sourceUrl);
    }
    if (text.trim()) {
      return [makeProjected(docPath, DOCS_PREAMBLE_SELECTOR, basename(docPath), 0, undefined, 1, Math.max(1, totalLines), text, sourceHash, [], sourceUrl, text)];
    }
    return [];
  }
  const bySelector = new Map(sections.map(section => [section.selector, section]));
  const projected: ProjectedSection[] = [];
  const firstHeadingByte = sections[0]?.headingStartByte ?? bytes.length;
  const preamble = bytes.subarray(0, firstHeadingByte).toString("utf8");
  if (preamble.trim()) {
    projected.push(makeProjected(docPath, DOCS_PREAMBLE_SELECTOR, basename(docPath), 0, undefined, 1, Math.max(1, preamble.split("\n").length), preamble, sourceHash, [], sourceUrl, text));
  }
  for (const section of sections) {
    const hierarchy: string[] = [section.title];
    let parent = section.parent ? bySelector.get(section.parent) : undefined;
    while (parent) {
      hierarchy.unshift(parent.title);
      parent = parent.parent ? bySelector.get(parent.parent) : undefined;
    }
    const body = bytes.subarray(section.headingStartByte, section.ownEndByte).toString("utf8");
    if (!body.trim()) continue;
    projected.push(makeProjected(docPath, section.selector, section.title, section.level, section.parent, section.headingStartLine, section.ownEndLine, body, sourceHash, hierarchy, sourceUrl, text));
  }
  return projected;
}

export function makeProjected(
  docPath: string,
  selector: string,
  title: string,
  level: number,
  parent: string | undefined,
  startLine: number,
  endLine: number,
  body: string,
  sourceHash: string,
  hierarchy: string[],
  sourceUrl: string | undefined,
  docHeadText?: string,
): ProjectedSection {
  const role = authorityRole(docPath, docHeadText ?? body);
  const hierarchyLabel = hierarchy.length ? hierarchy.join(" > ") : title;
  const retrievalText = `File: ${docPath}\nAuthority role: ${role}\nSection: ${hierarchyLabel}\n\n${body}`;
  return {
    virtualPath: virtualSectionPath(docPath, selector),
    selector,
    docPath,
    title,
    hierarchy: hierarchyLabel,
    level,
    parent,
    startLine,
    endLine,
    sourceHash,
    body,
    retrievalText,
    retrievalHash: sha256Hex(retrievalText),
    authorityRole: role,
    sourceUrl,
  };
}
