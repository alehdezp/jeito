import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  findActiveLabForPath,
  isLabCwdSpec,
  resolveLabCwd,
  type LabCwdResolution,
} from "./lab-workspace.ts";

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

export function dedupeDoubledScopePath(cwd: string, input: string): string | undefined {
  const expanded = expandTilde(input);
  if (!expanded || isAbsolute(expanded)) return undefined;
  const direct = resolve(cwd, expanded);
  if (existsSync(direct)) return undefined;
  const norm = expanded.replace(/\\/g, "/").replace(/^\.\//, "");
  const segs = norm.split("/").filter(Boolean);
  if (segs.length < 3) return undefined;
  const maxPrefix = Math.floor((segs.length - 1) / 2);
  for (let k = maxPrefix; k >= 1; k--) {
    let repeated = true;
    for (let i = 0; i < k; i++) {
      if (segs[i] !== segs[k + i]) {
        repeated = false;
        break;
      }
    }
    if (!repeated) continue;
    const dedupedRel = [...segs.slice(0, k), ...segs.slice(2 * k)].join("/");
    const candidate = resolve(cwd, dedupedRel);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

export function resolvePath(cwd: string, input: string): string {
  const expanded = expandTilde(input);
  if (isAbsolute(expanded)) return expanded;
  const direct = resolve(cwd, expanded);
  if (!existsSync(direct)) {
    const deduped = dedupeDoubledScopePath(cwd, expanded);
    if (deduped) return deduped;
  }
  return direct;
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
  if (rel === "") return ".";
  if (!rel.startsWith("..") && !rel.includes(`..${"/"}`)) {
    return rel || ".";
  }
  // Canonicalize symlinked macOS/Unix cwd (e.g. `/tmp` -> `/private/tmp`) against canonicalized `absolutePath`
  try {
    const canonCwd = realpathSync(cwd);
    if (canonCwd !== cwd) {
      const canonRel = relative(canonCwd, absolutePath);
      if (canonRel === "") return ".";
      if (!canonRel.startsWith("..") && !canonRel.includes(`..${"/"}`)) {
        return canonRel || ".";
      }
    }
  } catch {}
  return absolutePath;
}

export { isLabCwdSpec, type LabCwdResolution };

/** Resolve tool `cwd` supporting `@lab` / `@lab/<subpath>`, `~`, and relative/absolute dirs. */
export function resolveToolCwd(
  baseCwd: string,
  rawCwd: string | undefined,
  ctxOrSessionId?: unknown,
): LabCwdResolution {
  const trimmed = typeof rawCwd === "string" ? rawCwd.trim() : "";
  if (!trimmed) {
    const active = findActiveLabForPath(baseCwd);
    return {
      isLab: Boolean(active),
      effectiveCwd: baseCwd,
      ...(active ? { lab: active } : {}),
    };
  }
  if (isLabCwdSpec(trimmed)) {
    return resolveLabCwd(trimmed, baseCwd, ctxOrSessionId);
  }
  const effectiveCwd = resolve(baseCwd, expandTilde(trimmed));
  const active = findActiveLabForPath(effectiveCwd);
  return {
    isLab: Boolean(active),
    effectiveCwd,
    ...(active ? { lab: active } : {}),
  };
}
