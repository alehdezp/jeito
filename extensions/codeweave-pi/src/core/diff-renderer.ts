import { structuredPatch } from "diff";
import { splitLogicalLines } from "./text-normalize.ts";

export function firstChangedLine(before: string, after: string): number | undefined {
  const a = splitLogicalLines(before).lines;
  const b = splitLogicalLines(after).lines;
  const max = Math.max(a.length, b.length);
  for (let i = 0; i < max; i++) {
    if (a[i] !== b[i]) return i + 1;
  }
  return undefined;
}

export function renderSimpleDiff(before: string, after: string, context = 3): string {
  if (before === after) return "No changes.";
  const patch = structuredPatch("a", "b", before, after, "", "", { context: Math.max(0, context) });
  if (!patch.hunks.length) return "No changes.";
  const rows: string[] = [];
  for (const hunk of patch.hunks) {
    rows.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`);
    let oldLine = hunk.oldStart;
    let newLine = hunk.newStart;
    for (const line of hunk.lines) {
      const prefix = line[0];
      const body = line.slice(1);
      if (prefix === " ") {
        rows.push(` ${newLine}:${body}`);
        oldLine++;
        newLine++;
      } else if (prefix === "-") {
        rows.push(`-${oldLine}:${body}`);
        oldLine++;
      } else if (prefix === "+") {
        rows.push(`+${newLine}:${body}`);
        newLine++;
      } else {
        rows.push(line);
      }
    }
  }
  return rows.join("\n");
}
