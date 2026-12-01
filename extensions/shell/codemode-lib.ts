// Compounding codemode lib.* lens & exported-helper store (session-scoped + workspace/project-scoped under ~/.pi/navigation/projects/).
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { collectHelperFreeIdentifiers, isCollidingHelperName } from "./codemode-precompile.ts";
import { withFileLock } from "./codemode-store.ts";
export const LIB_ENTRY_TYPE = "jeito-codemode-lib";
export const LIB_VALIDATION_PARAMS = [
  "tools", "read", "grep", "find", "ls", "refs", "diff", "sh", "batch", "docs_search",
  "graph", "git", "gh", "docs", "code", "verify", "s1", "spill",
  "fs", "lib", "tx", "web", "models", "store", "load", "pack", "all", "data",
] as const;

const RESERVED_LIB_NAMES = new Set([
  "save", "call", "list", "inspect", "remove", "get",
  "then", "toJSON", "valueOf", "constructor", "__proto__", "prototype", "toString",
]);
const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

export type LensScope = "session" | "project" | "workspace";

export interface StoredLens {
  name: string;
  source: string;
  doc: string;
  scope: LensScope;
  savedAt: string;
  sourceHash?: string;
  imports?: string[];
  importBindings?: string[];
  freeIdentifiers?: string[];
  needsNode?: boolean;
}

export function computeLensSourceHash(source: string, imports?: string[]): string {
  const payload = imports && imports.length > 0 ? `${imports.join("\n")}\n${source}` : source;
  return createHash("sha256").update(payload, "utf8").digest("hex").slice(0, 8).toUpperCase();
}

export function stripLensTypeScript(source: string): string {
  const trimmed = String(source ?? "").trim();
  if (!trimmed) throw new Error("lib.save requires non-empty function source");
  try {
    const wrapped = `const __lens__ = (\n${trimmed}\n);`;
    const stripped = stripTypeScriptTypes(wrapped, { mode: "strip" });
    const start = stripped.indexOf("(\n");
    const end = stripped.lastIndexOf("\n);");
    if (start >= 0 && end > start) {
      return stripped.slice(start + 2, end).trim();
    }
  } catch {
    // Fall through to validator so JS syntax error message is surfaced directly.
  }
  return trimmed;
}

export function validateLensSource(source: string, extraParams: string[] = []): string {
  const compiled = stripLensTypeScript(source);
  const params: string[] = [...LIB_VALIDATION_PARAMS];
  for (const p of extraParams) {
    if (IDENT_RE.test(p) && !params.includes(p)) params.push(p);
  }
  try {
    // Validate callable expression cleanly without executing it.
    new Function(...params, `return (${compiled})`);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid lib lens source: ${msg}`, { cause: error });
  }
  return compiled;
}

export function projectLibDir(cwd: string): string {
  const abs = resolve(cwd || process.cwd());
  const rawSlug = basename(abs).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const slug = rawSlug || "project";
  const hash12 = createHash("sha256").update(abs).digest("hex").slice(0, 12);
  return join(homedir(), ".pi", "navigation", "projects", `${slug}-${hash12}`, "lib");
}

const workspaceDirCache = new Map<string, string>();

/** Resolve git-common-dir workspace lib directory so worktrees share `// @persist workspace` helpers cleanly. */
export function workspaceLibDir(cwd: string): string {
  const abs = resolve(cwd || process.cwd());
  const cached = workspaceDirCache.get(abs);
  if (cached) return cached;
  let dir: string | undefined;
  try {
    const rawCommon = execFileSync("git", ["rev-parse", "--git-common-dir"], {
      cwd: abs,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    }).trim();
    if (rawCommon) {
      const resolvedCommon = resolve(abs, rawCommon);
      const canonicalCommon = existsSync(resolvedCommon) ? realpathSync(resolvedCommon) : resolvedCommon;
      const repoName = basename(dirname(canonicalCommon)) || basename(abs);
      const rawSlug = repoName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
      const slug = rawSlug || "workspace";
      const hash12 = createHash("sha256").update(canonicalCommon).digest("hex").slice(0, 12);
      dir = join(homedir(), ".pi", "navigation", "projects", `${slug}-${hash12}`, "workspace-lib");
    }
  } catch {
    // Not inside a git repo; fall back to projectLibDir.
  }
  const finalDir = dir ?? projectLibDir(abs);
  workspaceDirCache.set(abs, finalDir);
  return finalDir;
}

export function validateLensName(name: string, options: { disallowBuiltins?: boolean } = {}): string {
  const clean = String(name ?? "").trim();
  if (!IDENT_RE.test(clean) || RESERVED_LIB_NAMES.has(clean)) {
    throw new Error(`Invalid lib lens name ${JSON.stringify(name)}: must be a non-reserved JavaScript identifier`);
  }
  if (options.disallowBuiltins && isCollidingHelperName(clean)) {
    throw new Error(`Cannot export helper '${clean}': collides with built-in codemode global/verb.`);
  }
  return clean;
}

function resolveProjectLensPath(dir: string, name: string): string {
  const safeName = validateLensName(name);
  const rootDir = resolve(dir);
  const target = resolve(rootDir, `${safeName}.json`);
  if (!target.startsWith(rootDir + sep)) {
    throw new Error(`Invalid lib lens path for ${JSON.stringify(name)}: escapes project lens directory`);
  }
  return target;
}

export class CodemodeLibStore {
  private readonly sessionLenses = new Map<string, Map<string, StoredLens>>();
  private readonly hydratedSessions = new Set<string>();
  private readonly shownWorkspaceHelpers = new Map<string, Set<string>>();
  private readonly appendEntry?: (customType: string, data?: unknown) => void;

  constructor(appendEntry?: (customType: string, data?: unknown) => void) {
    this.appendEntry = appendEntry;
  }

  private sessionKey(ctx?: any): string {
    if (typeof ctx?.codemodeStateDir === "string" && ctx.codemodeStateDir) {
      return `dir:${ctx.codemodeStateDir}`;
    }
    return String(ctx?.sessionManager?.getSessionId?.() || "default");
  }

  private sessionDiskFile(ctx?: any): string | undefined {
    const dir = typeof ctx?.codemodeStateDir === "string" && ctx.codemodeStateDir ? ctx.codemodeStateDir : undefined;
    return dir ? join(dir, "cm-tools.json") : undefined;
  }

  private writeSessionDiskAtomic(file: string, map: Map<string, StoredLens>): void {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const obj: Record<string, StoredLens> = {};
    for (const [k, v] of map.entries()) obj[k] = v;
    const tmp = join(dirname(file), `.cm-tools-${randomUUID().slice(0, 8)}.tmp`);
    try {
      writeFileSync(tmp, JSON.stringify(obj, null, 2), { encoding: "utf8", mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, file);
    } catch (err) {
      try { unlinkSync(tmp); } catch {}
      throw err;
    }
  }

  private persistSessionDisk(ctx: any, map: Map<string, StoredLens>): void {
    const file = this.sessionDiskFile(ctx);
    if (!file) return;
    try {
      withFileLock(file, () => {
        this.writeSessionDiskAtomic(file, map);
      });
    } catch {}
  }

  private hydrateSessionDisk(ctx: any, map: Map<string, StoredLens>): void {
    const file = this.sessionDiskFile(ctx);
    if (!file || !existsSync(file)) return;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      for (const item of Object.values(parsed) as any[]) {
        if (!item || typeof item !== "object" || typeof item.name !== "string" || typeof item.source !== "string") continue;
        try {
          const safeName = validateLensName(item.name);
          const importBindings = Array.isArray(item.importBindings) ? item.importBindings.map(String) : [];
          const imports = Array.isArray(item.imports) ? item.imports.map(String) : [];
          const compiled = validateLensSource(item.source, importBindings);
          const freeIdentifiers = Array.isArray(item.freeIdentifiers)
            ? item.freeIdentifiers.map(String).filter(Boolean)
            : collectHelperFreeIdentifiers(compiled, safeName, importBindings);
          map.set(safeName, {
            name: safeName,
            source: compiled,
            doc: String(item.doc ?? ""),
            scope: "session",
            savedAt: String(item.savedAt ?? ""),
            sourceHash: typeof item.sourceHash === "string" && item.sourceHash ? item.sourceHash : computeLensSourceHash(compiled, imports),
            ...(imports.length > 0 ? { imports } : {}),
            ...(importBindings.length > 0 ? { importBindings } : {}),
            ...(freeIdentifiers.length > 0 ? { freeIdentifiers } : {}),
            ...(item.needsNode ? { needsNode: true } : {}),
          });
        } catch {}
      }
    } catch {}
  }

  private getSessionMap(ctx?: any): Map<string, StoredLens> {
    const key = this.sessionKey(ctx);
    let map = this.sessionLenses.get(key);
    if (!map) {
      map = new Map();
      this.sessionLenses.set(key, map);
    }
    if (!this.hydratedSessions.has(key)) {
      this.hydratedSessions.add(key);
      this.hydrateSessionDisk(ctx, map);
      const branch = ctx?.sessionManager?.getBranch?.();
      if (Array.isArray(branch)) {
        for (const entry of branch) {
          if (entry?.type !== "custom" || entry?.customType !== LIB_ENTRY_TYPE || !entry?.data) continue;
          const d = entry.data;
          if (d.op === "save" && typeof d.name === "string" && typeof d.source === "string") {
            try {
              const safeName = validateLensName(d.name);
              const importBindings = Array.isArray(d.importBindings) ? d.importBindings.map(String) : [];
              const imports = Array.isArray(d.imports) ? d.imports.map(String) : [];
              const compiled = validateLensSource(d.source, importBindings);
              const freeIdentifiers = Array.isArray(d.freeIdentifiers)
                ? d.freeIdentifiers.map(String).filter(Boolean)
                : collectHelperFreeIdentifiers(compiled, safeName, importBindings);
              map.set(safeName, {
                name: safeName,
                source: compiled,
                doc: String(d.doc ?? ""),
                scope: "session",
                savedAt: String(d.savedAt ?? ""),
                sourceHash: typeof d.sourceHash === "string" && d.sourceHash ? d.sourceHash : computeLensSourceHash(compiled, imports),
                ...(imports.length > 0 ? { imports } : {}),
                ...(importBindings.length > 0 ? { importBindings } : {}),
                ...(freeIdentifiers.length > 0 ? { freeIdentifiers } : {}),
                ...(d.needsNode ? { needsNode: true } : {}),
              });
            } catch {}
          } else if (d.op === "remove" && typeof d.name === "string") {
            try {
              map.delete(validateLensName(d.name));
            } catch {}
          }
        }
      }
    }
    return map;
  }

  save(
    args: {
      name: string;
      source: string;
      doc?: string;
      scope?: LensScope;
      imports?: string[];
      importBindings?: string[];
      freeIdentifiers?: string[];
      needsNode?: boolean;
      disallowBuiltins?: boolean;
    },
    ctx?: any,
  ): { ok: true; name: string; scope: LensScope; doc: string; sourceHash: string; path?: string } {
    const name = validateLensName(args?.name, { disallowBuiltins: args?.disallowBuiltins });
    const scope: LensScope = args?.scope === "workspace" ? "workspace" : args?.scope === "project" ? "project" : "session";
    const doc = String(args?.doc ?? "");
    const imports = Array.isArray(args?.imports) ? args.imports.map(String).filter(Boolean) : [];
    const importBindings = Array.isArray(args?.importBindings) ? args.importBindings.map(String).filter(Boolean) : [];
    const compiled = validateLensSource(args?.source, importBindings);
    const freeIdentifiers = Array.isArray(args?.freeIdentifiers)
      ? args.freeIdentifiers.map(String).filter(Boolean)
      : collectHelperFreeIdentifiers(compiled, name, importBindings);
    const sourceHash = computeLensSourceHash(compiled, imports);
    const needsNode = Boolean(args?.needsNode) || imports.some((s) => /["'`]node:/.test(s));
    const entry: StoredLens = {
      name,
      source: compiled,
      doc,
      scope,
      savedAt: new Date().toISOString(),
      sourceHash,
      ...(imports.length > 0 ? { imports } : {}),
      ...(importBindings.length > 0 ? { importBindings } : {}),
      ...(freeIdentifiers.length > 0 ? { freeIdentifiers } : {}),
      ...(needsNode ? { needsNode: true } : {}),
    };
    if (scope === "project" || scope === "workspace") {
      const cwd = ctx?.cwd || process.cwd();
      const dir = scope === "workspace" ? workspaceLibDir(cwd) : projectLibDir(cwd);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = resolveProjectLensPath(dir, name);
      writeFileSync(file, JSON.stringify(entry, null, 2), { encoding: "utf8", mode: 0o600 });
      return { ok: true, name, scope, doc, sourceHash, path: file };
    }
    const file = this.sessionDiskFile(ctx);
    if (file) {
      withFileLock(file, () => {
        const key = this.sessionKey(ctx);
        const wasHydrated = this.hydratedSessions.has(key);
        const map = this.getSessionMap(ctx);
        if (wasHydrated) this.hydrateSessionDisk(ctx, map);
        map.set(name, entry);
        try {
          this.writeSessionDiskAtomic(file, map);
        } catch {}
      });
    } else {
      const map = this.getSessionMap(ctx);
      map.set(name, entry);
    }
    try {
      if (typeof ctx?.sessionManager?.appendCustomEntry === "function") {
        ctx.sessionManager.appendCustomEntry(LIB_ENTRY_TYPE, { op: "save", ...entry });
      } else {
        this.appendEntry?.(LIB_ENTRY_TYPE, { op: "save", ...entry });
      }
    } catch {}
    return { ok: true, name, scope, doc, sourceHash };
  }

  private loadDiskLens(dir: string, name: string, scope: "project" | "workspace"): StoredLens | undefined {
    const file = resolveProjectLensPath(dir, name);
    if (!existsSync(file)) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as StoredLens;
      if (parsed && typeof parsed.source === "string") {
        const importBindings = Array.isArray(parsed.importBindings) ? parsed.importBindings.map(String) : [];
        const imports = Array.isArray(parsed.imports) ? parsed.imports.map(String) : [];
        const compiled = validateLensSource(parsed.source, importBindings);
        const freeIdentifiers = Array.isArray(parsed.freeIdentifiers)
          ? parsed.freeIdentifiers.map(String).filter(Boolean)
          : collectHelperFreeIdentifiers(compiled, name, importBindings);
        const sourceHash = typeof parsed.sourceHash === "string" && parsed.sourceHash
          ? parsed.sourceHash
          : computeLensSourceHash(compiled, imports);
        return {
          ...parsed,
          name,
          source: compiled,
          scope,
          sourceHash,
          ...(imports.length > 0 ? { imports } : {}),
          ...(importBindings.length > 0 ? { importBindings } : {}),
          ...(freeIdentifiers.length > 0 ? { freeIdentifiers } : {}),
          ...(parsed.needsNode ? { needsNode: true } : {}),
        };
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(`Corrupted or invalid ${scope} lib lens '${name}': ${msg}`, { cause: error });
    }
    return undefined;
  }

  inspect(
    args: { name: string; scope?: LensScope },
    ctx?: any,
  ): { ok: true; lens: StoredLens } | { ok: false; error: string } {
    const name = validateLensName(args?.name);
    const scope = args?.scope === "project" || args?.scope === "session" || args?.scope === "workspace" ? args.scope : undefined;
    if (!scope || scope === "session") {
      const sessionMap = this.getSessionMap(ctx);
      const inSession = sessionMap.get(name);
      if (inSession) {
        const compiled = validateLensSource(inSession.source, inSession.importBindings ?? []);
        const freeIdentifiers = Array.isArray(inSession.freeIdentifiers)
          ? inSession.freeIdentifiers
          : collectHelperFreeIdentifiers(compiled, name, inSession.importBindings);
        return {
          ok: true,
          lens: {
            ...inSession,
            name,
            source: compiled,
            sourceHash: inSession.sourceHash ?? computeLensSourceHash(compiled, inSession.imports),
            ...(freeIdentifiers.length > 0 ? { freeIdentifiers } : {}),
          },
        };
      }
      if (scope === "session") {
        return { ok: false, error: `Unknown session lib lens '${name}'. Call lib.list() to see saved lenses.` };
      }
    }
    const cwd = ctx?.cwd || process.cwd();
    if (!scope || scope === "workspace") {
      const ws = this.loadDiskLens(workspaceLibDir(cwd), name, "workspace");
      if (ws) return { ok: true, lens: ws };
      if (scope === "workspace") {
        return { ok: false, error: `Unknown workspace lib lens '${name}'. Call lib.list() to see saved lenses.` };
      }
    }
    if (!scope || scope === "project") {
      const pr = this.loadDiskLens(projectLibDir(cwd), name, "project");
      if (pr) return { ok: true, lens: pr };
      if (scope === "project") {
        return { ok: false, error: `Unknown project lib lens '${name}'. Call lib.list() to see saved lenses.` };
      }
    }
    return { ok: false, error: `Unknown lib lens '${name}'. Call lib.list() to see saved lenses.` };
  }

  private collectDirLenses(dir: string, scope: "project" | "workspace", merged: Map<string, StoredLens>): void {
    const resolvedDir = resolve(dir);
    if (!existsSync(resolvedDir)) return;
    for (const file of readdirSync(resolvedDir)) {
      if (!file.endsWith(".json")) continue;
      const target = resolve(resolvedDir, file);
      if (!target.startsWith(resolvedDir + sep)) continue;
      try {
        const parsed = JSON.parse(readFileSync(target, "utf8")) as StoredLens;
        if (parsed && typeof parsed.name === "string" && typeof parsed.source === "string") {
          const safeName = validateLensName(parsed.name);
          const importBindings = Array.isArray(parsed.importBindings) ? parsed.importBindings.map(String) : [];
          const imports = Array.isArray(parsed.imports) ? parsed.imports.map(String) : [];
          const compiled = validateLensSource(parsed.source, importBindings);
          const freeIdentifiers = Array.isArray(parsed.freeIdentifiers)
            ? parsed.freeIdentifiers.map(String).filter(Boolean)
            : collectHelperFreeIdentifiers(compiled, safeName, importBindings);
          merged.set(safeName, {
            ...parsed,
            name: safeName,
            source: compiled,
            scope,
            sourceHash: parsed.sourceHash ?? computeLensSourceHash(compiled, imports),
            ...(freeIdentifiers.length > 0 ? { freeIdentifiers } : {}),
          });
        }
      } catch {}
    }
  }

  list(ctx?: any): { ok: true; lenses: Array<{ name: string; doc: string; scope: LensScope; savedAt: string; sourceHash?: string }> } {
    const merged = new Map<string, StoredLens>();
    const cwd = ctx?.cwd || process.cwd();
    this.collectDirLenses(projectLibDir(cwd), "project", merged);
    const wsDir = workspaceLibDir(cwd);
    if (resolve(wsDir) !== resolve(projectLibDir(cwd))) {
      this.collectDirLenses(wsDir, "workspace", merged);
    }
    for (const [name, entry] of this.getSessionMap(ctx)) {
      merged.set(name, entry);
    }
    const lenses = [...merged.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(({ name, doc, scope, savedAt, sourceHash }) => ({ name, doc, scope, savedAt, ...(sourceHash ? { sourceHash } : {}) }));
    return { ok: true, lenses };
  }

  remove(args: { name: string; scope?: LensScope }, ctx?: any): { ok: true; name: string; removed: boolean } {
    const name = validateLensName(args?.name);
    let removed = false;
    if (!args?.scope || args.scope === "session") {
      const file = this.sessionDiskFile(ctx);
      if (file) {
        withFileLock(file, () => {
          const key = this.sessionKey(ctx);
          const wasHydrated = this.hydratedSessions.has(key);
          const map = this.getSessionMap(ctx);
          if (wasHydrated) this.hydrateSessionDisk(ctx, map);
          if (map.delete(name)) {
            removed = true;
            try {
              this.writeSessionDiskAtomic(file, map);
            } catch {}
          }
        });
      } else {
        const map = this.getSessionMap(ctx);
        if (map.delete(name)) {
          removed = true;
        }
      }
      if (removed) {
        try {
          if (typeof ctx?.sessionManager?.appendCustomEntry === "function") {
            ctx.sessionManager.appendCustomEntry(LIB_ENTRY_TYPE, { op: "remove", name });
          } else {
            this.appendEntry?.(LIB_ENTRY_TYPE, { op: "remove", name });
          }
        } catch {}
      }
    }
    const cwd = ctx?.cwd || process.cwd();
    if (!args?.scope || args.scope === "workspace") {
      const file = resolveProjectLensPath(workspaceLibDir(cwd), name);
      if (existsSync(file)) {
        try { unlinkSync(file); removed = true; } catch {}
      }
    }
    if (!args?.scope || args.scope === "project") {
      const file = resolveProjectLensPath(projectLibDir(cwd), name);
      if (existsSync(file)) {
        try { unlinkSync(file); removed = true; } catch {}
      }
    }
    return { ok: true, name, removed };
  }

  /**
   * Resolve saved helpers referenced by a cell's AST free identifiers (plus transitive helper dependencies).
   * Returns helpers in topological dependency order (dependencies first) and tracks first-use of workspace helpers.
   */
  resolveAutoImports(
    freeIdentifiers: string[],
    ctx?: any,
    options?: { excludeNames?: ReadonlySet<string> },
  ): Array<{ lens: StoredLens; firstUseWorkspace: boolean }> {
    if (!Array.isArray(freeIdentifiers) || freeIdentifiers.length === 0) return [];
    const excludeNames = options?.excludeNames;
    const key = this.sessionKey(ctx);
    let shownSet = this.shownWorkspaceHelpers.get(key);
    if (!shownSet) {
      shownSet = new Set();
      this.shownWorkspaceHelpers.set(key, shownSet);
    }
    const visited = new Set<string>();
    const ordered: StoredLens[] = [];

    const resolveOne = (name: string, depth: number) => {
      if (depth > 4 || visited.has(name) || excludeNames?.has(name) || isCollidingHelperName(name)) return;
      if (!IDENT_RE.test(name) || RESERVED_LIB_NAMES.has(name)) return;
      visited.add(name);
      let inspected: { ok: true; lens: StoredLens } | { ok: false; error: string };
      try {
        inspected = this.inspect({ name }, ctx);
      } catch {
        return;
      }
      if (!inspected.ok) return;
      const lens = inspected.lens;
      // Resolve transitive helper calls inside this helper's body first.
      const subFree = Array.isArray(lens.freeIdentifiers)
        ? lens.freeIdentifiers
        : collectHelperFreeIdentifiers(lens.source, lens.name, lens.importBindings);
      for (const dep of subFree) {
        if (dep !== name) resolveOne(dep, depth + 1);
      }
      ordered.push(lens);
    };

    for (const ident of freeIdentifiers) {
      resolveOne(ident, 0);
    }

    return ordered.map((lens) => {
      let firstUseWorkspace = false;
      if (lens.scope === "workspace") {
        const marker = `${lens.name}#${lens.sourceHash ?? ""}`;
        if (!shownSet!.has(marker)) {
          shownSet!.add(marker);
          firstUseWorkspace = true;
        }
      }
      return { lens, firstUseWorkspace };
    });
  }
}
