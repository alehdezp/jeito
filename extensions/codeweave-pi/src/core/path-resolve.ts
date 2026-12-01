import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

export function cleanPath(input: string): string {
  return input.startsWith("@") ? input.slice(1) : input;
}

/** Expand leading `~`, `~/`, or `~\` to `home` (never rewriting `~otheruser`). */
export function expandTilde(input: string, home = homedir()): string {
  const cleaned = cleanPath(input.trim());
  if (cleaned === "~") return home;
  if (cleaned.startsWith("~/") || cleaned.startsWith("~\\")) {
    return join(home, cleaned.slice(2));
  }
  return cleaned;
}

export function resolvePath(cwd: string, input: string): string {
  const expanded = expandTilde(input);
  return isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
}

export function canonicalExistingPath(path: string): string {
  return realpathSync(path);
}

export function canonicalMutationPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    try {
      return resolve(realpathSync(dirname(path)), path.split(/[\\/]/).pop() ?? "");
    } catch {
      return resolve(path);
    }
  }
}

export function displayPath(cwd: string, absolutePath: string, requested?: string): string {
  if (requested && cleanPath(requested).startsWith("/")) return cleanPath(requested);
  const rel = relative(cwd, absolutePath);
  return rel && !rel.startsWith("..") && !rel.includes(`..${"/"}`) ? rel || "." : absolutePath;
}
