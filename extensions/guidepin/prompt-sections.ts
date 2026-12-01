import { createHash } from "node:crypto";

export interface PromptSection {
  id: string;
  hash: string;
  content: string;
  isUser: boolean;
  startLine: number;
  endLine: number;
}

export interface ParsedPromptSections {
  jeitoRev: string | null;
  bodyRev: string;
  frontmatter: string | null;
  body: string;
  preamble: string;
  sections: PromptSection[];
}

export type SectionDiffStatus = "unchanged" | "differing" | "new-in-upstream" | "user-owned";

export interface SectionDiffEntry {
  id: string;
  status: SectionDiffStatus;
  isUser: boolean;
  upstreamHash?: string;
  userHash?: string;
  upstreamContent?: string;
  userContent?: string;
  diff?: string;
}

export interface PromptSectionDiff {
  upstreamRev: string;
  userRev: string | null;
  userBodyRev: string;
  entries: SectionDiffEntry[];
  unchanged: SectionDiffEntry[];
  differing: SectionDiffEntry[];
  newInUpstream: SectionDiffEntry[];
  userOwned: SectionDiffEntry[];
  changedIds: string[];
  hasUpstreamChanges: boolean;
}

const FRONTMATTER_RE = /^---\n([\s\S]*?)\n---(?:\n|$)/;
const EMPTY_FRONTMATTER_RE = /^---\n---(?:\n|$)/;
const JEITO_REV_RE = /^[ \t]*jeito_rev[ \t]*:[ \t]*(?:"([^"]*)"|'([^']*)'|([^\s#]+))/m;
const SECTION_MARKER_RE = /^[ \t]*<!--\s*section:\s*([A-Za-z0-9][A-Za-z0-9._:-]*)\s*-->[ \t]*$/;
const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/;

export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function splitFrontmatter(markdown: string): {
  frontmatter: string | null;
  jeitoRev: string | null;
  body: string;
  bodyStartLine: number;
} {
  const normalized = normalizeLineEndings(markdown);
  const match = FRONTMATTER_RE.exec(normalized);
  if (match) {
    const frontmatter = match[1];
    const body = normalized.slice(match[0].length);
    const revMatch = JEITO_REV_RE.exec(frontmatter);
    const rawRev = (revMatch?.[1] ?? revMatch?.[2] ?? revMatch?.[3] ?? "").trim();
    const prefixNewlines = (match[0].match(/\n/g) ?? []).length;
    return {
      frontmatter,
      jeitoRev: rawRev.length > 0 ? rawRev : null,
      body,
      bodyStartLine: prefixNewlines + 1,
    };
  }
  const emptyMatch = EMPTY_FRONTMATTER_RE.exec(normalized);
  if (emptyMatch) {
    const body = normalized.slice(emptyMatch[0].length);
    const prefixNewlines = (emptyMatch[0].match(/\n/g) ?? []).length;
    return {
      frontmatter: "",
      jeitoRev: null,
      body,
      bodyStartLine: prefixNewlines + 1,
    };
  }
  return {
    frontmatter: null,
    jeitoRev: null,
    body: normalized,
    bodyStartLine: 1,
  };
}

export function computeBodyRev(bodyAfterFrontmatter: string): string {
  const normalized = normalizeLineEndings(bodyAfterFrontmatter);
  return createHash("sha256").update(normalized).digest("hex").slice(0, 8).toUpperCase();
}

export function computeSectionHash(content: string): string {
  const normalized = normalizeLineEndings(content).trim();
  return createHash("sha256").update(normalized).digest("hex").slice(0, 8).toUpperCase();
}

export function parsePromptSections(markdown: string): ParsedPromptSections {
  const { frontmatter, jeitoRev, body, bodyStartLine } = splitFrontmatter(markdown);
  const bodyRev = computeBodyRev(body);
  const lines = body.split("\n");

  const preambleLines: string[] = [];
  const sections: PromptSection[] = [];
  let current: { id: string; startLine: number; lines: string[] } | null = null;
  let activeFence: { char: string; length: number } | null = null;

  const flushCurrent = (endLine: number) => {
    if (!current) return;
    const content = current.lines.join("\n").trim();
    sections.push({
      id: current.id,
      hash: computeSectionHash(content),
      content,
      isUser: current.id.startsWith("user:") || current.id.startsWith("kit:"),
      startLine: current.startLine,
      endLine,
    });
    current = null;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNum = bodyStartLine + i;

    if (activeFence) {
      const closeMatch = FENCE_CLOSE_RE.exec(line);
      if (
        closeMatch
        && closeMatch[1][0] === activeFence.char
        && closeMatch[1].length >= activeFence.length
      ) {
        activeFence = null;
      }
      if (current) current.lines.push(line);
      else preambleLines.push(line);
      continue;
    }

    const openMatch = FENCE_OPEN_RE.exec(line);
    if (openMatch) {
      const marker = openMatch[1];
      const info = openMatch[2] ?? "";
      // CommonMark: backtick fence info strings cannot contain backticks.
      if (marker[0] !== "`" || !info.includes("`")) {
        activeFence = { char: marker[0], length: marker.length };
        if (current) current.lines.push(line);
        else preambleLines.push(line);
        continue;
      }
    }

    const sectionMatch = SECTION_MARKER_RE.exec(line);
    if (sectionMatch) {
      flushCurrent(lineNum - 1);
      current = {
        id: sectionMatch[1],
        startLine: lineNum,
        lines: [],
      };
      continue;
    }

    if (current) current.lines.push(line);
    else preambleLines.push(line);
  }

  flushCurrent(bodyStartLine + lines.length - 1);

  return {
    jeitoRev,
    bodyRev,
    frontmatter,
    body,
    preamble: preambleLines.join("\n").trim(),
    sections,
  };
}

interface DiffOp {
  kind: "eq" | "del" | "add";
  line: string;
}

function computeLineOps(userLines: string[], upstreamLines: string[]): DiffOp[] {
  const n = userLines.length;
  const m = upstreamLines.length;

  // Guard against quadratic blowup on unexpectedly massive sections.
  if (n * m > 250_000) {
    return [
      ...userLines.map((line): DiffOp => ({ kind: "del", line })),
      ...upstreamLines.map((line): DiffOp => ({ kind: "add", line })),
    ];
  }

  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    const row = dp[i];
    const nextRow = dp[i + 1];
    for (let j = m - 1; j >= 0; j -= 1) {
      if (userLines[i] === upstreamLines[j]) {
        row[j] = nextRow[j + 1] + 1;
      } else {
        row[j] = nextRow[j] >= row[j + 1] ? nextRow[j] : row[j + 1];
      }
    }
  }

  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (userLines[i] === upstreamLines[j]) {
      ops.push({ kind: "eq", line: userLines[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ kind: "del", line: userLines[i] });
      i += 1;
    } else {
      ops.push({ kind: "add", line: upstreamLines[j] });
      j += 1;
    }
  }
  while (i < n) {
    ops.push({ kind: "del", line: userLines[i] });
    i += 1;
  }
  while (j < m) {
    ops.push({ kind: "add", line: upstreamLines[j] });
    j += 1;
  }
  return ops;
}

export function computeCompactLineDiff(userContent: string, upstreamContent: string, contextLines = 1): string {
  const userLines = userContent ? normalizeLineEndings(userContent).trim().split("\n") : [];
  const upstreamLines = upstreamContent ? normalizeLineEndings(upstreamContent).trim().split("\n") : [];
  const ops = computeLineOps(userLines, upstreamLines);

  const keep = new Uint8Array(ops.length);
  for (let i = 0; i < ops.length; i += 1) {
    if (ops[i].kind !== "eq") {
      const start = Math.max(0, i - contextLines);
      const end = Math.min(ops.length - 1, i + contextLines);
      for (let k = start; k <= end; k += 1) keep[k] = 1;
    }
  }

  const out: string[] = [];
  let skipped = false;
  for (let i = 0; i < ops.length; i += 1) {
    if (!keep[i]) {
      skipped = true;
      continue;
    }
    if (skipped && out.length > 0) out.push("  ...");
    skipped = false;
    const prefix = ops[i].kind === "del" ? "- " : ops[i].kind === "add" ? "+ " : "  ";
    out.push(`${prefix}${ops[i].line}`);
  }
  return out.join("\n");
}

export function diffPromptSections(upstreamMarkdown: string, userMarkdown: string): PromptSectionDiff {
  const upstream = parsePromptSections(upstreamMarkdown);
  const user = parsePromptSections(userMarkdown);

  const userById = new Map<string, PromptSection>();
  for (const sec of user.sections) {
    userById.set(sec.id, sec);
  }
  const upstreamIds = new Set(upstream.sections.map((sec) => sec.id));

  const entries: SectionDiffEntry[] = [];
  const unchanged: SectionDiffEntry[] = [];
  const differing: SectionDiffEntry[] = [];
  const newInUpstream: SectionDiffEntry[] = [];
  const userOwned: SectionDiffEntry[] = [];

  for (const up of upstream.sections) {
    if (up.isUser) {
      const entry: SectionDiffEntry = {
        id: up.id,
        status: "user-owned",
        isUser: true,
        upstreamHash: up.hash,
        upstreamContent: up.content,
      };
      entries.push(entry);
      userOwned.push(entry);
      continue;
    }

    const existing = userById.get(up.id);
    if (!existing) {
      const diff = up.content
        ? up.content.split("\n").map((line) => `+ ${line}`).join("\n")
        : "";
      const entry: SectionDiffEntry = {
        id: up.id,
        status: "new-in-upstream",
        isUser: false,
        upstreamHash: up.hash,
        upstreamContent: up.content,
        diff,
      };
      entries.push(entry);
      newInUpstream.push(entry);
      continue;
    }

    if (existing.hash === up.hash) {
      const entry: SectionDiffEntry = {
        id: up.id,
        status: "unchanged",
        isUser: false,
        upstreamHash: up.hash,
        userHash: existing.hash,
        upstreamContent: up.content,
        userContent: existing.content,
      };
      entries.push(entry);
      unchanged.push(entry);
    } else {
      const entry: SectionDiffEntry = {
        id: up.id,
        status: "differing",
        isUser: false,
        upstreamHash: up.hash,
        userHash: existing.hash,
        upstreamContent: up.content,
        userContent: existing.content,
        diff: computeCompactLineDiff(existing.content, up.content),
      };
      entries.push(entry);
      differing.push(entry);
    }
  }

  for (const sec of user.sections) {
    if (sec.isUser || !upstreamIds.has(sec.id)) {
      const entry: SectionDiffEntry = {
        id: sec.id,
        status: "user-owned",
        isUser: sec.isUser,
        userHash: sec.hash,
        userContent: sec.content,
      };
      entries.push(entry);
      userOwned.push(entry);
    }
  }

  const changedIds = entries
    .filter((e) => e.status === "differing" || e.status === "new-in-upstream")
    .map((e) => e.id);

  return {
    upstreamRev: upstream.bodyRev,
    userRev: user.jeitoRev,
    userBodyRev: user.bodyRev,
    entries,
    unchanged,
    differing,
    newInUpstream,
    userOwned,
    changedIds,
    hasUpstreamChanges: changedIds.length > 0,
  };
}

export function sectionStatusBadge(status: SectionDiffStatus): string {
  switch (status) {
    case "unchanged":
      return "[jeito:match]";
    case "differing":
      return "[jeito:custom]";
    case "new-in-upstream":
      return "[jeito:new]";
    case "user-owned":
      return "[user]";
  }
}

export function formatPromptStatus(options: {
  activePath: string;
  exists: boolean;
  diff: PromptSectionDiff;
}): string {
  const { activePath, exists, diff } = options;
  const revLabel = diff.userRev ?? "unversioned";
  const revMatch = diff.userRev === diff.upstreamRev && !diff.hasUpstreamChanges;
  const lines = [
    `APPEND_SYSTEM.md: ${activePath}${exists ? "" : " (missing)"}`,
    `Rev: ${revLabel} vs upstream ${diff.upstreamRev} (${revMatch ? "up to date" : diff.hasUpstreamChanges ? `${diff.changedIds.length} section update(s)` : "rev header differs"})`,
    "Sections:",
  ];
  for (const entry of diff.entries) {
    lines.push(`  ${sectionStatusBadge(entry.status)} ${entry.id}`);
  }
  return lines.join("\n");
}

export function formatPromptDiff(diff: PromptSectionDiff, activePath?: string): string {
  const relevant = diff.entries.filter(
    (entry) => entry.status === "differing" || entry.status === "new-in-upstream",
  );
  if (relevant.length === 0) {
    return `APPEND_SYSTEM.md matches upstream sections (upstream rev ${diff.upstreamRev}).`;
  }
  const header = activePath
    ? `Diff vs upstream (rev ${diff.upstreamRev}) for ${activePath} (- local, + upstream):`
    : `Diff vs upstream (rev ${diff.upstreamRev}) (- local, + upstream):`;
  const blocks = [header];
  for (const entry of relevant) {
    blocks.push(`\n=== ${sectionStatusBadge(entry.status)} ${entry.id} ===`);
    if (entry.diff) blocks.push(entry.diff);
  }
  return blocks.join("\n");
}

export function extractUserSections(markdown: string): PromptSection[] {
  return parsePromptSections(markdown).sections.filter((sec) => sec.isUser);
}

export function mergeUserSections(upstreamMarkdown: string, existingMarkdown: string): string {
  const userSections = extractUserSections(existingMarkdown);
  if (userSections.length === 0) return upstreamMarkdown;
  const upstreamIds = new Set(parsePromptSections(upstreamMarkdown).sections.map((sec) => sec.id));
  const toAppend = userSections.filter((sec) => !upstreamIds.has(sec.id));
  if (toAppend.length === 0) return upstreamMarkdown;
  const base = normalizeLineEndings(upstreamMarkdown).replace(/\n*$/, "");
  const blocks = toAppend.map((sec) => `<!-- section: ${sec.id} -->\n\n${sec.content}`);
  return `${base}\n\n${blocks.join("\n\n")}\n`;
}
