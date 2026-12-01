#!/usr/bin/env node
// Mechanical contributor gate & session telemetry analyzer for `docs/harness-evolution-protocol.md`:
//   1. Validates `.pi/experiments/<slug>.md` Experiment Cards (Gate 4).
//   2. Audits Pi `.jsonl` session transcripts for Escape-Hatches (Gate 1), Repeat-Read Thrash,
//      and Voluntary Tool Adoption & Citation Rate (Lens 4).

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const REQUIRED_CARD_HEADINGS = [
  "hypothesis & cognitive target",
  "cross-tool harmony & epistemic contract",
  "oracle ceiling design & falsifier",
  "predecessors replaced / deleted on promotion",
];
const VALID_CARD_STATUSES = new Set([
  "proposed",
  "prototyping",
  "ceiling-verified",
  "promoted",
  "retired-with-autopsy",
]);

const BASH_ESCAPE_RE = /(?:^|[;&|]\s*|\$\(\s*)(?:rg|ripgrep|grep|egrep|fgrep|cat|sed|awk|find)\b/;
const CODEMODE_FS_BYPASS_RE = /\b(?:readFileSync|readdirSync|fs\.promises\.readFile|fs\.promises\.readdir)\b/;

export function validateExperimentCardText(markdown, fileLabel = "<card>") {
  const errors = [];
  const norm = String(markdown ?? "").replace(/\r\n/g, "\n");
  const statusMatch = /^status\s*:\s*["']?([a-z-]+)["']?\s*$/im.exec(norm);
  if (!statusMatch) {
    errors.push(`${fileLabel}: missing frontmatter/line 'status: <proposed|prototyping|ceiling-verified|promoted|retired-with-autopsy>'`);
  } else if (!VALID_CARD_STATUSES.has(statusMatch[1].toLowerCase())) {
    errors.push(`${fileLabel}: invalid status '${statusMatch[1]}' (expected one of ${[...VALID_CARD_STATUSES].join(", ")})`);
  }
  const headings = [...norm.matchAll(/^#{1,3}\s+(.+)$/gm)].map(m => m[1].trim().toLowerCase());
  for (const req of REQUIRED_CARD_HEADINGS) {
    if (!headings.some(h => h.includes(req))) {
      errors.push(`${fileLabel}: missing required section heading matching '## ${req}'`);
    }
  }
  return { ok: errors.length === 0, status: statusMatch?.[1]?.toLowerCase() ?? null, errors };
}

export function validateExperimentDirectory(expDir) {
  if (!existsSync(expDir)) return { ok: true, cards: [], errors: [] };
  const cards = [];
  const errors = [];
  for (const name of readdirSync(expDir).sort()) {
    if (!name.endsWith(".md") || name === "dogfood-friction-log.md" || name === "README.md") continue;
    const full = join(expDir, name);
    if (!statSync(full).isFile()) continue;
    const res = validateExperimentCardText(readFileSync(full, "utf8"), name);
    cards.push({ file: name, status: res.status, ok: res.ok });
    errors.push(...res.errors);
  }
  return { ok: errors.length === 0, cards, errors };
}

export function analyzeSessionTranscript(jsonlText) {
  const lines = String(jsonlText ?? "").split(/\r?\n/).filter(Boolean);
  const toolCounts = {};
  const escapeHatches = [];
  const readTargets = [];
  const uniqueReadKeys = new Set();
  let repeatReads = 0;
  const deliveredPaths = new Set();
  const citedOrEditedPaths = new Set();

  const toolCallById = new Map();

  for (const line of lines) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const msg = entry?.message ?? entry;
    if (!msg || typeof msg !== "object") continue;

    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block?.type === "thinking" || block?.type === "text") {
          const txt = String(block.thinking ?? block.text ?? "");
          for (const p of deliveredPaths) {
            const shortName = basename(p);
            if (txt.includes(p) || (shortName.length >= 5 && txt.includes(shortName))) {
              citedOrEditedPaths.add(p);
            }
          }
        }
        if (block?.type === "toolCall" || block?.type === "tool_use") {
          const name = String(block.name ?? "");
          const args = block.arguments ?? block.input ?? {};
          toolCounts[name] = (toolCounts[name] ?? 0) + 1;
          if (block.id) toolCallById.set(block.id, { name, args });

          if (name === "bash" && typeof args.command === "string" && BASH_ESCAPE_RE.test(args.command)) {
            escapeHatches.push({ kind: "bash_shell_search_or_read", sample: args.command.slice(0, 120) });
          }
          if (name === "codemode" && typeof args.code === "string" && CODEMODE_FS_BYPASS_RE.test(args.code)) {
            escapeHatches.push({ kind: "codemode_raw_node_fs", sample: args.code.split("\n")[0].slice(0, 120) });
          }
          if (name === "read") {
            const targets = [
              ...(typeof args.path === "string" ? [args.path] : []),
              ...(Array.isArray(args.paths) ? args.paths : []),
            ];
            for (const t of targets) {
              const key = String(t).trim();
              if (!key) continue;
              readTargets.push(key);
              if (uniqueReadKeys.has(key)) repeatReads++;
              else uniqueReadKeys.add(key);
            }
          }
          if (name === "edit" && typeof args.input === "string") {
            for (const m of args.input.matchAll(/^\[([^\]#]+)#/gm)) {
              const edited = m[1].trim();
              for (const dp of deliveredPaths) {
                if (edited.endsWith(dp) || dp.endsWith(edited)) citedOrEditedPaths.add(dp);
              }
            }
          }
        }
      }
    }

    if (msg.role === "toolResult" || msg.role === "tool") {
      const call = toolCallById.get(msg.toolCallId ?? msg.tool_use_id);
      if (call && ["grep", "refs", "docs_search", "read"].includes(call.name)) {
        const text = Array.isArray(msg.content)
          ? msg.content.map(c => c?.text ?? "").join("\n")
          : String(msg.content ?? "");
        for (const m of text.matchAll(/(?:^|\s|\[)([A-Za-z0-9_./-]+\.(?:ts|tsx|js|mjs|go|rs|py|md|yaml|proto))\b/gm)) {
          if (deliveredPaths.size < 500) deliveredPaths.add(m[1]);
        }
      }
    }
  }

  return {
    toolCounts,
    escapeHatchCount: escapeHatches.length,
    escapeHatches: escapeHatches.slice(0, 15),
    totalReadTargets: readTargets.length,
    repeatReadCount: repeatReads,
    repeatReadRate: readTargets.length > 0 ? Number((repeatReads / readTargets.length).toFixed(3)) : 0,
    deliveredPathCount: deliveredPaths.size,
    citedOrEditedCount: citedOrEditedPaths.size,
    citationRate: deliveredPaths.size > 0 ? Number((citedOrEditedPaths.size / deliveredPaths.size).toFixed(3)) : 0,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const root = resolve(process.cwd());
  const expDirIdx = args.indexOf("--experiments-dir");
  const expDir = expDirIdx >= 0 ? resolve(args[expDirIdx + 1]) : join(root, ".pi/experiments");
  const sessionIdx = args.indexOf("--session");

  const cardReport = validateExperimentDirectory(expDir);
  const output = { cards: cardReport };

  if (sessionIdx >= 0 && args[sessionIdx + 1]) {
    const target = resolve(args[sessionIdx + 1]);
    output.session = analyzeSessionTranscript(readFileSync(target, "utf8"));
  }

  console.log(JSON.stringify(output, null, 2));
  if (!cardReport.ok) process.exit(1);
}
