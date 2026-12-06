#!/usr/bin/env node
// Sync canonical `shared/lab-workspace.ts` to standalone extension shipping copies (byte-identical).
import { copyFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = resolve(ROOT, "shared/lab-workspace.ts");
const DESTS = [
  "extensions/codeweave-pi/src/core/lab-workspace.ts",
  "extensions/shell/lab-workspace.ts",
  "extensions/guidepin/lab-workspace.ts",
];
for (const rel of DESTS) copyFileSync(SRC, resolve(ROOT, rel));
