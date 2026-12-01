import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type Stats } from "node:fs";
import { join } from "node:path";

import { canonicalProjectPath } from "./project-root.ts";

// Process-local candidate choice only. Keeping the selection after stop prevents
// a queued shutdown/refresh callback from resuming prepared work.
const indexedRoots = new Set<string>();

/** Code maintenance owner for this process: the package-owned indexed Core, or
 * nothing. Retired CRG stores and bindings are neither evidence of ownership nor
 * a reason to refuse one; they are never read, adopted, migrated or deleted. */
export function codeMaintenanceOwner(root: string): "unowned" | "indexed" {
  return indexedRoots.has(canonicalProjectPath(root)) ? "indexed" : "unowned";
}

/** Strict first-read boundary for the candidate's two project metadata files.
 * Missing is allowed; malformed, aliased or oversized is never missing. Existing
 * readJson consumers deliberately retain their permissive behavior below. */
export function readCandidateMetadata(root: string, name: ".pi-navigation.json" | ".pi/navigation/state.json"): any {
  const refused = () => new Error("Candidate metadata is invalid, aliased, oversized or changed; automatic selection refused");
  if (realpathSync(root) !== root || ![".pi-navigation.json", ".pi/navigation/state.json"].includes(name)) throw refused();
  const limit = 1_048_576;
  const parts = name.split("/");
  let path = root;
  let selected: Stats | undefined;
  for (let index = 0; index < parts.length; index++) {
    path = join(path, parts[index]);
    try { selected = lstatSync(path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw refused();
    }
    if (selected.isSymbolicLink() || realpathSync(path) !== path) throw refused();
    if (index < parts.length - 1 && !selected.isDirectory()) throw refused();
  }
  const regular = (stat: Stats) => stat.isFile() && stat.nlink === 1 && stat.size <= limit;
  if (!selected || !regular(selected)) throw refused();
  const same = (stat: Stats) => regular(stat) && stat.dev === selected.dev && stat.ino === selected.ino
    && stat.size === selected.size && stat.mtimeMs === selected.mtimeMs && stat.ctimeMs === selected.ctimeMs;
  let descriptor: number;
  try { descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch { throw refused(); }
  try {
    // Check the opened object and canonical path before reading even one byte.
    if (!same(fstatSync(descriptor)) || realpathSync(path) !== path || !same(lstatSync(path))) throw refused();
    const bytes = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(descriptor, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length > limit || !same(fstatSync(descriptor)) || realpathSync(path) !== path || !same(lstatSync(path))) throw refused();
    const raw = bytes.subarray(0, length);
    const text = raw.toString("utf8");
    if (!Buffer.from(text).equals(raw)) throw refused();
    const value = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw refused();
    return value;
  } catch { throw refused(); }
  finally { closeSync(descriptor); }
}

/** Inspect without reserving ownership. Invalid metadata throws; it is never
 * treated as an absent configuration. Retired CRG/CodeGraph stores are
 * deliberately not inspected: the indexed directory is independent, and reading
 * an old store would imply an ownership decision that was never taken. */
export function inspectCodeMaintenanceOwner(root: string): { owner: "unowned" | "indexed" } {
  root = realpathSync(root);
  readCandidateMetadata(root, ".pi-navigation.json");
  readCandidateMetadata(root, ".pi/navigation/state.json");
  return { owner: indexedRoots.has(root) ? "indexed" : "unowned" };
}

export function selectCandidateCodeOwner(root: string): void {
  root = realpathSync(root);
  // Validate before reserving: an unreadable binding is not a missing one.
  inspectCodeMaintenanceOwner(root);
  indexedRoots.add(root);
}
