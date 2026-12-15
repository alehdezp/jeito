// Stateful `ego.*` browser bridge for codemode:
// - Auto-detects `ego-browser` CLI on PATH (or JEITO_EGO_BIN for tests)
// - Persists `spaceId` and `pageLabel` in session `cm-store.json` across calls
// - Automatically loads returned/captured screenshots for same-turn `image()` forwarding
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, extname, isAbsolute, join, resolve, sep } from "node:path";
import {
  computeVisualDiffPng,
  cropRgba,
  decodePng,
  encodePng,
  isPngBuffer,
  stackPngsVertically,
  stitchPngStrip,
  type DomSourceBox,
  type Rect,
  type VisualDiffCluster,
} from "./codemode-ego-png.ts";
import type { CodemodeSharedStore } from "./codemode-store.ts";
import { isDotGitInternalPath, isRestrictedReadOnlyContext, isSecretWorkspacePath, isSensitiveSystemPath, redactSecretsText, redactSecretsValue } from "./secret-redactor.ts";
export const EGO_STORE_KEY = "__jeito_ego_state__";
const EGO_META_SENTINEL = "__JEITO_EGO_META__:";
const EGO_DEFAULT_TIMEOUT_MS = 60_000;
const EGO_MAX_SCREENSHOT_BYTES = 16 * 1024 * 1024;
const EGO_SNAPSHOT_DEFAULT_MAX_TOKENS = 4100;
const EGO_SNAPSHOT_HARD_MAX_TOKENS = 4500;

export interface EgoSavedRef {
  ref: string;
  attrId: string;
  tag: string;
  role?: string;
  type?: string;
  text?: string;
  label?: string;
  name?: string;
  placeholder?: string;
  source?: string;
  component?: string;
  framework?: "react" | "vue" | "svelte";
  sensitive?: boolean;
}

export interface EgoTabState {
  pageLabel?: string;
  url?: string;
  refs?: Record<string, EgoSavedRef>;
  updatedAt: number;
}

export interface EgoPersistedState {
  spaceId?: number | string;
  pageLabel?: string;
  serverName?: string;
  updatedAt?: number;
  refs?: Record<string, EgoSavedRef>;
  tabs?: Record<string, EgoTabState>;
  baselinesByUrl?: Record<string, string>;
  updateNoticeShown?: boolean;
}

const EGO_UPDATE_NOTICE_LINE_RE = /^\s*\[ego-browser:notice\][^\r\n]*(?:ego lite update is available|update is available)[^\r\n]*$/i;

export function stripEgoUpdateNotices(text: string): { cleaned: string; hadNotice: boolean } {
  if (typeof text !== "string" || !text) return { cleaned: text, hadNotice: false };
  const lines = text.split(/\r?\n/);
  let hadNotice = false;
  const kept: string[] = [];
  for (const line of lines) {
    if (EGO_UPDATE_NOTICE_LINE_RE.test(line)) {
      hadNotice = true;
      continue;
    }
    kept.push(line);
  }
  return { cleaned: hadNotice ? kept.join("\n").trim() : text, hadNotice };
}

export interface EgoRunOptions {
  space?: number | string;
  page?: string;
  preserveDefaultPage?: boolean;
  screenshot?: boolean | string;
  timeoutMs?: number;
  serverName?: string;
  bin?: string;
  cwd?: string;
  isFn?: boolean;
  data?: unknown;
}

export interface EgoImageBlock {
  type: "image";
  data: string;
  mimeType: string;
}

export interface EgoPageError {
  kind: "error" | "unhandledrejection" | "console.error" | "network";
  message: string;
  source?: string;
  status?: number;
  url?: string;
  method?: string;
  failure?: string;
  timestamp?: number;
}

export interface EgoFailedRequest {
  url?: string;
  status?: number;
  method?: string;
  failure?: string;
  message: string;
  timestamp?: number;
}

export interface EgoRunResult {
  ok: boolean;
  spaceId: number | string | null;
  pageLabel: string | null;
  value?: unknown;
  output: string;
  stderr?: string;
  exitCode: number | null;
  screenshotPath?: string;
  image?: EgoImageBlock;
  pageErrors?: EgoPageError[];
  consoleErrors: string[];
  failedRequests: EgoFailedRequest[];
  text?: string;
  error?: string;
}

export interface EgoXrayOptions extends EgoRunOptions {
  url?: string;
  selector?: string;
  viewportWidth?: number;
  viewportHeight?: number;
  maxElements?: number;
}

export interface EgoXrayElement {
  ref: string;
  tag: string;
  role?: string;
  type?: string;
  text?: string;
  value?: string;
  sensitive?: boolean;
  source?: string;
  component?: string;
  framework?: "react" | "vue" | "svelte";
  rect: { x: number; y: number; width: number; height: number; right: number; bottom: number };
  flags: string[];
}
export type EgoLayoutCollisionKind =
  | "TEXT_OCCLUDED"
  | "CONTROL_OCCLUDED"
  | "CONTROL_COLLISION"
  | "PIN_CLUSTER_COLLAPSE"
  | "DUPLICATE_FILTER_ROW";

export interface EgoLayoutCollision {
  kind: EgoLayoutCollisionKind;
  target?: string;
  coveredBy?: string;
  by?: string;
  overlapPx?: number;
  ref?: string;
  a?: string;
  b?: string;
  axis?: "x" | "y";
  coordPx?: number;
  count?: number;
  total?: number;
  overlap?: string;
  labels?: string[];
  source?: string;
}

export interface EgoXrayResult extends EgoRunResult {
  elements: EgoXrayElement[];
  overflowRefs: string[];
  overflowCount: number;
  documentOverflowX: boolean;
  viewportWidth: number;
  frozenAnimations: boolean;
  layoutCollisions: EgoLayoutCollision[];
  collisionCount: number;
  snapshot: string;
  url?: string;
  title?: string;
}
export function detectEgoBrowserBin(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const override = String(env.JEITO_EGO_BIN ?? "").trim();
  if (override) {
    return existsSync(override) ? override : undefined;
  }
  const pathEnv = String(env.PATH ?? "");
  const names = process.platform === "win32" ? ["ego-browser.exe", "ego-browser.cmd", "ego-browser"] : ["ego-browser"];
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      try {
        if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
      } catch {}
    }
  }
  return undefined;
}

export function getEgoState(sharedStore: CodemodeSharedStore): EgoPersistedState {
  const raw = sharedStore.get(EGO_STORE_KEY);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const rec = raw as Record<string, unknown>;
  const refs = rec.refs && typeof rec.refs === "object" && !Array.isArray(rec.refs)
    ? (rec.refs as Record<string, EgoSavedRef>)
    : undefined;
  let tabs: Record<string, EgoTabState> | undefined;
  if (rec.tabs && typeof rec.tabs === "object" && !Array.isArray(rec.tabs)) {
    const cleanTabs: Record<string, EgoTabState> = {};
    for (const [k, v] of Object.entries(rec.tabs as Record<string, unknown>)) {
      if (!k || !v || typeof v !== "object" || Array.isArray(v)) continue;
      const tv = v as Record<string, unknown>;
      cleanTabs[k] = {
        ...(typeof tv.pageLabel === "string" && tv.pageLabel ? { pageLabel: tv.pageLabel } : {}),
        ...(typeof tv.url === "string" && tv.url ? { url: tv.url } : {}),
        ...(tv.refs && typeof tv.refs === "object" && !Array.isArray(tv.refs)
          ? { refs: tv.refs as Record<string, EgoSavedRef> }
          : {}),
        updatedAt: typeof tv.updatedAt === "number" && Number.isFinite(tv.updatedAt) ? tv.updatedAt : Date.now(),
      };
    }
    if (Object.keys(cleanTabs).length > 0) tabs = cleanTabs;
  }
  const baselinesByUrl = rec.baselinesByUrl && typeof rec.baselinesByUrl === "object" && !Array.isArray(rec.baselinesByUrl)
    ? (rec.baselinesByUrl as Record<string, string>)
    : undefined;
  return {
    ...(typeof rec.spaceId === "number" || typeof rec.spaceId === "string" ? { spaceId: rec.spaceId } : {}),
    ...(typeof rec.pageLabel === "string" && rec.pageLabel ? { pageLabel: rec.pageLabel } : {}),
    ...(typeof rec.serverName === "string" && rec.serverName ? { serverName: rec.serverName } : {}),
    ...(typeof rec.updatedAt === "number" ? { updatedAt: rec.updatedAt } : {}),
    ...(refs ? { refs } : {}),
    ...(tabs ? { tabs } : {}),
    ...(baselinesByUrl ? { baselinesByUrl } : {}),
    ...(rec.updateNoticeShown === true ? { updateNoticeShown: true } : {}),
  };
}

function getSavedTabRefs(saved: EgoPersistedState, pageOpt?: string): Record<string, EgoSavedRef> | undefined {
  const explicit = typeof pageOpt === "string" && pageOpt.trim() ? pageOpt.trim() : "";
  if (explicit) {
    const tabRefs = saved.tabs?.[explicit]?.refs;
    if (tabRefs) return tabRefs;
    if (saved.pageLabel === explicit) return saved.refs;
    return undefined;
  }
  const activeKey = saved.pageLabel || "p1";
  return saved.tabs?.[activeKey]?.refs ?? saved.tabs?.main?.refs ?? saved.refs;
}

export function resetEgoState(sharedStore: CodemodeSharedStore): { ok: true } {
  sharedStore.set(EGO_STORE_KEY, undefined);
  return { ok: true };
}

const ALLOWED_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const DENIED_BASENAME_RE = /(?:^|[._-])(?:key|secret|token|auth)(?:$|[._-])|(?:key|secret|token|auth)/i;
const DENIED_ENV_SEGMENT_RE = /^\.env(?:\..+)?$/i;

function resolveCanonicalPath(targetPath: string): string {
  const abs = resolve(targetPath);
  if (existsSync(abs)) {
    try { return realpathSync(abs); } catch { return abs; }
  }
  const tail: string[] = [];
  let cur = abs;
  while (true) {
    const parent = dirname(cur);
    if (parent === cur) return abs;
    tail.unshift(basename(cur));
    cur = parent;
    if (existsSync(cur)) {
      try { return join(realpathSync(cur), ...tail); } catch { return abs; }
    }
  }
}

function isDeniedScreenshotPath(candidatePath: string): string | undefined {
  const home = homedir();
  const deniedRoots = [
    join(home, ".ssh"),
    join(home, ".pi"),
    join(home, ".aws"),
    "/etc",
    "/private/etc",
  ].map(resolveCanonicalPath);
  const norm = resolve(candidatePath);
  const canonical = resolveCanonicalPath(norm);
  for (const check of [norm, canonical]) {
    for (const root of deniedRoots) {
      if (check === root || check.startsWith(root + sep)) {
        return `Refused screenshot path inside sensitive directory: ${candidatePath}`;
      }
    }
    const segments = check.split(/[\\/]+/).filter(Boolean);
    for (const seg of segments) {
      if (DENIED_ENV_SEGMENT_RE.test(seg)) {
        return `Refused screenshot path targeting .env file: ${candidatePath}`;
      }
    }
    const base = basename(check);
    if (DENIED_BASENAME_RE.test(base)) {
      return `Refused screenshot path with sensitive filename: ${candidatePath}`;
    }
  }
  return undefined;
}

export function validateScreenshotPath(
  candidatePath: string,
  cwd?: string,
): { ok: true; path: string } | { ok: false; error: string } {
  const raw = String(candidatePath ?? "").trim();
  if (!raw || raw.includes("\0")) {
    return { ok: false, error: "Invalid screenshot path" };
  }
  const absPath = isAbsolute(raw) ? resolve(raw) : resolve(cwd || process.cwd(), raw);
  const rawExt = extname(absPath).toLowerCase();
  if (!ALLOWED_IMAGE_EXTS.has(rawExt)) {
    return { ok: false, error: `Refused screenshot '${raw}': unsupported extension '${rawExt || "(none)"}' (expected .png/.jpg/.jpeg/.webp/.gif)` };
  }
  const realPath = resolveCanonicalPath(absPath);
  const realExt = extname(realPath).toLowerCase();
  if (!ALLOWED_IMAGE_EXTS.has(realExt)) {
    return { ok: false, error: `Refused screenshot '${raw}': resolved target has unsupported extension '${realExt || "(none)"}'` };
  }
  const deniedErr = isDeniedScreenshotPath(absPath) ?? isDeniedScreenshotPath(realPath);
  if (deniedErr) {
    return { ok: false, error: deniedErr };
  }
  const allowedRoots = [tmpdir(), "/tmp", "/private/tmp", cwd || process.cwd()]
    .filter(Boolean)
    .map((r) => resolveCanonicalPath(r));
  const inAllowedRoot = allowedRoots.some((root) => realPath.startsWith(root + sep));
  if (!inAllowedRoot) {
    return { ok: false, error: `Refused screenshot '${raw}': resolved path escapes tmpdir and workspace cwd` };
  }
  return { ok: true, path: realPath };
}

function detectImageMagicMime(buf: Buffer): string | undefined {
  if (
    buf.length >= 8
    && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return "image/png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    buf.length >= 12
    && buf.subarray(0, 4).toString("ascii") === "RIFF"
    && buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  if (buf.length >= 6) {
    const hdr = buf.subarray(0, 6).toString("ascii");
    if (hdr === "GIF87a" || hdr === "GIF89a") return "image/gif";
  }
  return undefined;
}

function readScreenshotBlock(
  filePath: string,
  cwd?: string,
): { ok: true; block: EgoImageBlock; resolvedPath: string } | { ok: false; error: string } {
  const check = validateScreenshotPath(filePath, cwd);
  if (!check.ok) return check;
  try {
    if (!existsSync(check.path)) {
      return { ok: false, error: `Screenshot file not found: ${filePath}` };
    }
    const st = statSync(check.path);
    if (!st.isFile() || st.size === 0 || st.size > EGO_MAX_SCREENSHOT_BYTES) {
      return { ok: false, error: `Screenshot file is empty, not a regular file, or exceeds ${EGO_MAX_SCREENSHOT_BYTES} bytes` };
    }
    const buf = readFileSync(check.path);
    const mimeType = detectImageMagicMime(buf);
    if (!mimeType) {
      return { ok: false, error: `Refused screenshot '${filePath}': file failed image magic-byte header verification` };
    }
    return { ok: true, block: { type: "image", data: buf.toString("base64"), mimeType }, resolvedPath: check.path };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

const EGO_DIAG_RING_MAX = 25;

const EGO_DIAG_RING_INSTALL_SNIPPET = [
  `() => {`,
  `  try {`,
  `    const w = typeof window !== "undefined" ? window : globalThis;`,
  `    if (!w) return;`,
  `    const MAX = ${EGO_DIAG_RING_MAX};`,
  `    if (!Array.isArray(w.__jeitoDiagRing)) w.__jeitoDiagRing = [];`,
  `    if (w.__jeitoDiagRingInstalled) return;`,
  `    w.__jeitoDiagRingInstalled = true;`,
  `    const push = (entry) => {`,
  `      try {`,
  `        const ring = Array.isArray(w.__jeitoDiagRing) ? w.__jeitoDiagRing : (w.__jeitoDiagRing = []);`,
  `        ring.push({ ...entry, timestamp: Date.now() });`,
  `        if (ring.length > MAX) ring.splice(0, ring.length - MAX);`,
  `      } catch {}`,
  `    };`,
  `    const fmtArg = (a) => {`,
  `      if (typeof a === "string") return a;`,
  `      if (a instanceof Error) return a.stack || (a.name + ": " + a.message);`,
  `      try { return JSON.stringify(a); } catch { return String(a); }`,
  `    };`,
  `    if (typeof w.addEventListener === "function") {`,
  `      w.addEventListener("error", (ev) => {`,
  `        const msg = ev && ev.error && (ev.error.stack || ev.error.message)`,
  `          ? String(ev.error.stack || ev.error.message)`,
  `          : String((ev && ev.message) || "Uncaught page error");`,
  `        const src = ev && ev.filename ? String(ev.filename) + (ev.lineno ? ":" + ev.lineno : "") : undefined;`,
  `        push({ kind: "error", message: msg, ...(src ? { source: src } : {}) });`,
  `      });`,
  `      w.addEventListener("unhandledrejection", (ev) => {`,
  `        const r = ev ? ev.reason : undefined;`,
  `        const msg = r instanceof Error`,
  `          ? (r.stack || (r.name + ": " + r.message))`,
  `          : (typeof r === "string" ? r : fmtArg(r ?? "Unhandled promise rejection"));`,
  `        push({ kind: "unhandledrejection", message: msg });`,
  `      });`,
  `    }`,
  `    const con = w.console || (typeof console !== "undefined" ? console : null);`,
  `    if (con && typeof con.error === "function" && !con.error.__jeitoDiagWrapped) {`,
  `      const origErr = con.error.bind(con);`,
  `      const wrapped = function (...args) {`,
  `        try { push({ kind: "console.error", message: args.map(fmtArg).join(" ") }); } catch {}`,
  `        return origErr(...args);`,
  `      };`,
  `      wrapped.__jeitoDiagWrapped = true;`,
  `      try { con.error = wrapped; } catch {}`,
  `    }`,
  `    if (typeof w.fetch === "function" && !w.fetch.__jeitoDiagWrapped) {`,
  `      const origFetch = w.fetch.bind(w);`,
  `      const wrappedFetch = function (input, init) {`,
  `        const reqUrl = typeof input === "string"`,
  `          ? input`,
  `          : (input && typeof input.url === "string" ? input.url : String(input || ""));`,
  `        return Promise.resolve(origFetch(input, init)).then(`,
  `          (res) => {`,
  `            try {`,
  `              if (res && typeof res.status === "number" && res.status >= 400) {`,
  `                const u = String(res.url || reqUrl);`,
  `                push({ kind: "network", status: res.status, url: u, message: "HTTP " + res.status + (res.statusText ? " " + res.statusText : "") + " " + u });`,
  `              }`,
  `            } catch {}`,
  `            return res;`,
  `          },`,
  `          (err) => {`,
  `            try { push({ kind: "network", url: reqUrl, message: "fetch failed: " + (err && err.message ? err.message : String(err)) + (reqUrl ? " " + reqUrl : "") }); } catch {}`,
  `            throw err;`,
  `          },`,
  `        );`,
  `      };`,
  `      wrappedFetch.__jeitoDiagWrapped = true;`,
  `      try { w.fetch = wrappedFetch; } catch {}`,
  `    }`,
  `  } catch {}`,
  `}`,
].join("\n");

const EGO_DIAG_RING_COLLECT_SNIPPET = [
  `() => {`,
  `  try {`,
  `    const w = typeof window !== "undefined" ? window : globalThis;`,
  `    const out = Array.isArray(w && w.__jeitoDiagRing) ? w.__jeitoDiagRing.slice(-${EGO_DIAG_RING_MAX}) : [];`,
  `    const perf = (w && w.performance) || (typeof performance !== "undefined" ? performance : null);`,
  `    if (perf && typeof perf.getEntriesByType === "function") {`,
  `      const seenNet = new Set(out.filter((e) => e && e.kind === "network").map((e) => String(e.status || "") + "|" + String(e.url || "")));`,
  `      for (const entry of perf.getEntriesByType("resource") || []) {`,
  `        if (entry && typeof entry.responseStatus === "number" && entry.responseStatus >= 400) {`,
  `          const u = String(entry.name || "");`,
  `          const key = String(entry.responseStatus) + "|" + u;`,
  `          if (!seenNet.has(key)) {`,
  `            seenNet.add(key);`,
  `            out.push({ kind: "network", status: entry.responseStatus, url: u, message: "HTTP " + entry.responseStatus + " " + u, timestamp: Date.now() });`,
  `          }`,
  `        }`,
  `      }`,
  `    }`,
  `    return out.slice(-${EGO_DIAG_RING_MAX});`,
  `  } catch {`,
  `    return [];`,
  `  }`,
  `}`,
].join("\n");

export function buildEgoWrapperScript(
  jsBody: string,
  state: {
    space: number | string | null;
    pageLabel: string;
    targetNativeLabel?: string;
    explicitPage?: boolean;
    screenshot: boolean | string;
  },
): string {
  const targetNativeLabel = state.targetNativeLabel || state.pageLabel;
  return [
    `const __EGO_SAVED_SPACE__ = ${JSON.stringify(state.space)};`,
    `const __EGO_SAVED_PAGE__ = ${JSON.stringify(state.pageLabel)};`,
    `const __EGO_TARGET_LABEL__ = ${JSON.stringify(targetNativeLabel)};`,
    `const __EGO_EXPLICIT_PAGE__ = ${JSON.stringify(Boolean(state.explicitPage))};`,
    `const __EGO_SCREENSHOT__ = ${JSON.stringify(state.screenshot)};`,
    `const __EGO_SENTINEL__ = ${JSON.stringify(EGO_META_SENTINEL)};`,
    `const __egoInstallDiagRing = ${EGO_DIAG_RING_INSTALL_SNIPPET};`,
    `const __egoCollectDiagRing = ${EGO_DIAG_RING_COLLECT_SNIPPET};`,
    `const __egoHostDiagRing = [];`,
    `const __egoPushHostDiag = (entry) => {`,
    `  __egoHostDiagRing.push({ ...entry, timestamp: Date.now() });`,
    `  if (__egoHostDiagRing.length > ${EGO_DIAG_RING_MAX}) __egoHostDiagRing.splice(0, __egoHostDiagRing.length - ${EGO_DIAG_RING_MAX});`,
    `};`,
    `let task = null;`,
    `let page = null;`,
    `if (typeof listTaskSpaces === "function" && typeof taskSpace === "function") {`,
    `  const __spaces = await listTaskSpaces();`,
    `  const __entry = __EGO_SAVED_SPACE__ == null ? undefined : __spaces.find((s) => s && (s.id === __EGO_SAVED_SPACE__ || s.spaceId === __EGO_SAVED_SPACE__ || s.name === __EGO_SAVED_SPACE__));`,
    `  if (!__entry) {`,
    `    const __spaceName = typeof __EGO_SAVED_SPACE__ === "string" && __EGO_SAVED_SPACE__.trim() ? __EGO_SAVED_SPACE__.trim() : "jeito-codemode-task";`,
    `    task = await taskSpace(__spaceName);`,
    `  } else if (__entry.ownership === "user" && typeof claimTaskSpace === "function") {`,
    `    task = await claimTaskSpace(__entry.id ?? __entry.spaceId);`,
    `  } else if (__entry.ownership === "agentDelegatedToUser" && typeof takeOverTaskSpace === "function") {`,
    `    task = await takeOverTaskSpace(__entry.id ?? __entry.spaceId);`,
    `  } else {`,
    `    task = await taskSpace(__entry.id ?? __entry.spaceId);`,
    `  }`,
    `  const __managed = typeof task?.pages === "function" ? await task.pages() : [];`,
    `  const __matchManaged = (lbl) => Array.isArray(__managed) && Boolean(lbl) && __managed.some((p) => p && (p.label === lbl || p === lbl));`,
    `  const __resolvedMatch = __matchManaged(__EGO_TARGET_LABEL__) ? __EGO_TARGET_LABEL__ : (__matchManaged(__EGO_SAVED_PAGE__) ? __EGO_SAVED_PAGE__ : null);`,
    `  if (__resolvedMatch && typeof task?.page === "function") {`,
    `    page = task.page(__resolvedMatch);`,
    `  } else if (__EGO_EXPLICIT_PAGE__) {`,
    `    if (typeof task?.newPage === "function") {`,
    `      try {`,
    `        page = await task.newPage({ as: __EGO_SAVED_PAGE__ });`,
    `      } catch {`,
    `        try {`,
    `          page = await task.newPage(__EGO_SAVED_PAGE__);`,
    `        } catch {`,
    `          page = await task.newPage();`,
    `        }`,
    `      }`,
    `    }`,
    `  } else if (Array.isArray(__managed) && __managed.length > 0) {`,
    `    const __first = __managed[0];`,
    `    const __firstLbl = typeof __first === "string" ? __first : (__first && typeof __first === "object" && typeof __first.label === "string" ? __first.label : "");`,
    `    page = __firstLbl && typeof task?.page === "function" ? task.page(__firstLbl) : __first;`,
    `  } else if (typeof task?.tabs === "function" && typeof task?.adopt === "function") {`,
    `    const __tabs = await task.tabs();`,
    `    if (Array.isArray(__tabs) && __tabs.length > 0) page = await task.adopt(__tabs[0].page ?? __tabs[0]);`,
    `  }`,
    `  if (!page && typeof task?.newPage === "function") {`,
    `    page = await task.newPage();`,
    `  }`,
    `}`,
    `const __egoDiagAttached = new WeakSet();`,
    `const __egoDiagInitAttached = new WeakSet();`,
    `const __egoWrappedPages = new WeakMap();`,
    `const __egoTrackedPages = [];`,
    `const __egoAttachDiagSync = (raw) => {`,
    `  if (!raw || (typeof raw !== "object" && typeof raw !== "function")) return;`,
    `  if (__egoDiagAttached.has(raw)) return;`,
    `  __egoDiagAttached.add(raw);`,
    `  __egoTrackedPages.push(raw);`,
    `  if (typeof raw.on === "function") {`,
    `    try {`,
    `      raw.on("pageerror", (err) => __egoPushHostDiag({ kind: "error", message: err && (err.stack || err.message) ? String(err.stack || err.message) : String(err) }));`,
    `      raw.on("console", (msg) => { if (msg && typeof msg.type === "function" && msg.type() === "error") { let locUrl = ""; try { const loc = typeof msg.location === "function" ? msg.location() : undefined; if (loc && typeof loc.url === "string") locUrl = loc.url; } catch {} const txt = typeof msg.text === "function" ? String(msg.text()) : String(msg); if (/(?:^|\\/)favicon\\.ico(?:[?#].*)?$/i.test(locUrl) || (/favicon\\.ico/i.test(txt) && /\\b404\\b/i.test(txt))) return; __egoPushHostDiag({ kind: "console.error", ...(locUrl ? { source: locUrl } : {}), message: txt }); } });`,
    `      raw.on("response", (res) => { if (res && typeof res.status === "function" && res.status() >= 400) { const u = typeof res.url === "function" ? String(res.url()) : ""; if (res.status() === 404 && /(?:^|\\/)favicon\\.ico(?:[?#].*)?$/i.test(u)) return; let method; try { const rq = typeof res.request === "function" ? res.request() : res.request; method = typeof rq?.method === "function" ? String(rq.method()) : (rq?.method ? String(rq.method) : undefined); } catch {} __egoPushHostDiag({ kind: "network", status: res.status(), url: u, ...(method ? { method } : {}), message: "HTTP " + res.status() + " " + u }); } });`,
    `      raw.on("requestfailed", (req) => { try { const u = typeof req?.url === "function" ? String(req.url()) : String(req?.url || ""); const failObj = typeof req?.failure === "function" ? req.failure() : req?.failure; const reason = (failObj && failObj.errorText) ? String(failObj.errorText) : "request failed"; const method = typeof req?.method === "function" ? String(req.method()) : (req?.method ? String(req.method) : undefined); __egoPushHostDiag({ kind: "network", url: u, ...(method ? { method } : {}), failure: reason, message: "Request failed (" + reason + ") " + u }); } catch {} });`,
    `    } catch {}`,
    `  }`,
    `};`,
    `const __egoAttachDiagAsync = async (raw) => {`,
    `  if (!raw || (typeof raw !== "object" && typeof raw !== "function")) return;`,
    `  __egoAttachDiagSync(raw);`,
    `  if (__egoDiagInitAttached.has(raw)) return;`,
    `  __egoDiagInitAttached.add(raw);`,
    `  if (typeof raw.addInitScript === "function") {`,
    `    try { await raw.addInitScript(__egoInstallDiagRing); } catch {}`,
    `  } else if (typeof raw.cdp === "function") {`,
    `    try { await raw.cdp("Page.addScriptToEvaluateOnNewDocument", { source: "(" + __egoInstallDiagRing.toString() + ")();" }); } catch {}`,
    `  }`,
    `  if (typeof raw.evaluate === "function") { try { await raw.evaluate(__egoInstallDiagRing); } catch {} }`,
    `};`,
    `const __egoCollectPageErrors = async (targetPages) => {`,
    `  let out = [];`,
    `  const seen = new Set();`,
    `  const addErr = (e) => {`,
    `    if (!e || typeof e !== "object") return;`,
    `    const k = String(e.kind || "") + "|" + String(e.status || "") + "|" + String(e.url || "") + "|" + String(e.message || "");`,
    `    if (!seen.has(k)) { seen.add(k); out.push(e); }`,
    `  };`,
    `  for (const p of targetPages) {`,
    `    if (p && typeof p.evaluate === "function") {`,
    `      try {`,
    `        const inPage = await p.evaluate(__egoCollectDiagRing);`,
    `        if (Array.isArray(inPage)) for (const e of inPage) addErr(e);`,
    `      } catch {}`,
    `    }`,
    `  }`,
    `  for (const h of __egoHostDiagRing) addErr(h);`,
    `  if (out.length > ${EGO_DIAG_RING_MAX}) out = out.slice(-${EGO_DIAG_RING_MAX});`,
    `  return out;`,
    `};`,
    `const __EGO_DEFAULT_STYLE_PROPS__ = ["display","visibility","opacity","position","width","height","color","backgroundColor","borderColor","borderRadius","padding","gap","fontSize","zIndex"];`,
    `const __EGO_AUDIT_INTERACTIVE_SEL__ = ${JSON.stringify(EGO_SNAPSHOT_INTERACTIVE_SELECTOR)};`,
    `const __egoAuditInPage = (cfg) => {`,
    EGO_IS_SENSITIVE_HELPER_JS,
    EGO_SCRUB_HELPERS_JS,
    EGO_LAYOUT_COLLISIONS_HELPER_JS,
    `  const tokens = {};`,
    `  const tokenNames = new Set();`,
    `  const addProps = (st) => { if (!st) return; for (let i = 0; i < st.length; i++) { const p = st[i]; if (typeof p === "string" && p.startsWith("--")) tokenNames.add(p); } };`,
    `  const walkRules = (rules) => { if (!rules) return; for (const r of Array.from(rules)) { if (!r) continue; if (r.style) addProps(r.style); if (r.cssRules) walkRules(r.cssRules); } };`,
    `  try { for (const sheet of Array.from(document.styleSheets || [])) { try { walkRules(sheet.cssRules); } catch {} } } catch {}`,
    `  addProps(document.documentElement && document.documentElement.style);`,
    `  addProps(document.body && document.body.style);`,
    `  const rootSt = typeof window.getComputedStyle === "function" && document.documentElement ? window.getComputedStyle(document.documentElement) : null;`,
    `  const bodySt = typeof window.getComputedStyle === "function" && document.body ? window.getComputedStyle(document.body) : null;`,
    `  for (const rawName of Array.from(tokenNames).sort().slice(0, 200)) {`,
    `    const vRoot = rootSt ? String(rootSt.getPropertyValue(rawName) || "").trim() : "";`,
    `    const vBody = !vRoot && bodySt ? String(bodySt.getPropertyValue(rawName) || "").trim() : "";`,
    `    tokens[rawName] = vRoot || vBody || "";`,
    `  }`,
    `  const scanRoot = cfg.selector ? document.querySelector(cfg.selector) : (document.body || document.documentElement);`,
    `  const elements = [];`,
    `  const elEntries = [];`,
    `  const seen = new Set();`,
    `  let nextRefNum = 1;`,
    `  if (scanRoot && typeof scanRoot.querySelectorAll === "function") {`,
    `    for (const el of Array.from(scanRoot.querySelectorAll(cfg.interactiveSelector) || [])) {`,
    `      if (!el || seen.has(el) || elements.length >= cfg.maxElements) continue;`,
    `      seen.add(el);`,
    `      const st = typeof window.getComputedStyle === "function" ? window.getComputedStyle(el) : null;`,
    `      const r = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : { x: 0, y: 0, width: 0, height: 0, right: 0, bottom: 0 };`,
    `      const width = Math.round(Number(r.width || 0) * 10) / 10;`,
    `      const height = Math.round(Number(r.height || 0) * 10) / 10;`,
    `      const visible = Boolean((!st || (st.display !== "none" && st.visibility !== "hidden" && st.opacity !== "0")) && (width > 0 || height > 0));`,
    `      if (!visible && cfg.includeHidden !== true) continue;`,
    `      const tag = String(el.tagName || "div").toLowerCase();`,
    `      const inputType = tag === "input" ? String(el.getAttribute?.("type") || el.type || "text").toLowerCase() : undefined;`,
    `      const scrubbed = isAlwaysScrubbedEl(el, inputType);`,
    `      let refId = el.getAttribute?.("data-jeito-ref");`,
    `      if (!refId) { refId = "e" + (nextRefNum++); try { el.setAttribute("data-jeito-ref", refId); } catch {} }`,
    `      const role = el.getAttribute?.("role") || undefined;`,
    `      const nameAttr = String(el.getAttribute?.("name") || "").trim();`,
    `      const ariaLabel = String(el.getAttribute?.("aria-label") || "").replace(/\\s+/g, " ").trim();`,
    `      const placeholder = String(el.getAttribute?.("placeholder") || "").replace(/\\s+/g, " ").trim();`,
    `      const text = scrubbed ? "[REDACTED]" : String(ariaLabel || extractSafeElementText(el) || placeholder || "").replace(/\\s+/g, " ").trim().slice(0, 120);`,
    `      const ceAttr = el.getAttribute?.("contenteditable");`,
    `      const isCe = el.isContentEditable === true || ceAttr === "" || /^(?:true|plaintext-only)$/i.test(String(ceAttr || ""));`,
    `      let value;`,
    `      if (tag === "input" || tag === "textarea" || tag === "select" || isCe) {`,
    `        if (scrubbed) value = "[REDACTED]";`,
    `        else if (el.value !== undefined && el.value !== null) value = String(el.value).slice(0, 120);`,
    `      }`,
    `      const x = Math.round(Number(r.x ?? r.left ?? 0) * 10) / 10;`,
    `      const y = Math.round(Number(r.y ?? r.top ?? 0) * 10) / 10;`,
    `      const rect = { x, y, width, height, right: Math.round(Number(r.right ?? (x + width)) * 10) / 10, bottom: Math.round(Number(r.bottom ?? (y + height)) * 10) / 10 };`,
    `      const entry = { ref: "@" + refId, tag, ...(el.id ? { id: el.id } : {}), ...(role ? { role } : {}), ...(inputType ? { type: inputType } : {}), ...(nameAttr ? { name: nameAttr } : {}), ...(text ? { text } : {}), ...(value !== undefined ? { value } : {}), ...(scrubbed ? { sensitive: true, scrubbed: true } : {}), visible, ...(el.disabled ? { disabled: true } : {}), rect };`,
    `      elements.push(entry);`,
    `      elEntries.push({ _el: el, ref: entry.ref, tag, text, rect });`,
    `    }`,
    `  }`,
    `  const layoutCollisions = cfg.checkLayout === false ? [] : collectLayoutCollisions(scanRoot, elEntries, null, { checkControlOcclusion: true });`,
    `  const occlusions = layoutCollisions.filter((c) => c && (c.kind === "CONTROL_OCCLUDED" || c.kind === "TEXT_OCCLUDED"));`,
    `  const vpW = (typeof window !== "undefined" && window.innerWidth) || document.documentElement?.clientWidth || 0;`,
    `  const vpH = (typeof window !== "undefined" && window.innerHeight) || document.documentElement?.clientHeight || 0;`,
    `  const scrollW = Math.max(Number(document.documentElement?.scrollWidth || 0), Number(document.body?.scrollWidth || 0));`,
    `  const scrollH = Math.max(Number(document.documentElement?.scrollHeight || 0), Number(document.body?.scrollHeight || 0));`,
    `  const overflowX = vpW > 0 ? Math.max(0, Math.round(scrollW - vpW)) : 0;`,
    `  const maxScrollY = vpH > 0 ? Math.max(0, Math.round(scrollH - vpH)) : 0;`,
    `  const observedOrigins = (() => {`,
    `    const set = new Set();`,
    `    try { if (typeof location !== "undefined" && location.origin && location.origin !== "null") set.add(location.origin); } catch {}`,
    `    try {`,
    `      const entries = typeof performance !== "undefined" && typeof performance.getEntriesByType === "function" ? performance.getEntriesByType("resource") : [];`,
    `      for (const r of Array.from(entries || [])) {`,
    `        try { const u = new URL(String(r?.name || ""), typeof location !== "undefined" ? location.href : undefined); if (u.origin && u.origin !== "null") set.add(u.origin); } catch {}`,
    `      }`,
    `    } catch {}`,
    `    return Array.from(set).slice(0, 20);`,
    `  })();`,
    `  return {`,
    `    ok: true,`,
    `    url: typeof location !== "undefined" ? String(location.href || "") : "",`,
    `    title: typeof document !== "undefined" ? String(document.title || "") : "",`,
    `    viewport: { width: vpW, height: vpH },`,
    `    observedOrigins,`,
    `    tokens,`,
    `    elements,`,
    `    elementCount: elements.length,`,
    `    layoutCollisions,`,
    `    collisions: layoutCollisions,`,
    `    occlusions,`,
    `    collisionCount: layoutCollisions.length,`,
    `    overflowX,`,
    `    maxScrollY,`,
    `    activeElement: readActiveElementInfo(),`,
    `  };`,
    `};`,
    `const __egoStylesInPage = (cfg) => {`,
    `  const toKebab = (s) => String(s || "").replace(/[A-Z]/g, (m) => "-" + m.toLowerCase());`,
    `  const resolveSel = (raw) => {`,
    `    const s = String(raw || "").trim();`,
    `    if (s === ":root") return document.documentElement ? [document.documentElement] : [];`,
    `    const q = /^@e\\d+$/.test(s) ? '[data-jeito-ref="' + s.slice(1) + '"]' : s;`,
    `    if (cfg.all) return Array.from(document.querySelectorAll(q) || []);`,
    `    const el = document.querySelector(q);`,
    `    return el ? [el] : [];`,
    `  };`,
    `  const inspectEl = (el) => {`,
    `    const cs = typeof window.getComputedStyle === "function" ? window.getComputedStyle(el) : null;`,
    `    const r = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : { x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 };`,
    `    const rect = { x: Math.round(Number(r.x ?? r.left ?? 0) * 10) / 10, y: Math.round(Number(r.y ?? r.top ?? 0) * 10) / 10, width: Math.round(Number(r.width || 0) * 10) / 10, height: Math.round(Number(r.height || 0) * 10) / 10, top: Math.round(Number(r.top ?? r.y ?? 0) * 10) / 10, left: Math.round(Number(r.left ?? r.x ?? 0) * 10) / 10, right: Math.round(Number(r.right ?? ((r.x ?? r.left ?? 0) + (r.width || 0))) * 10) / 10, bottom: Math.round(Number(r.bottom ?? ((r.y ?? r.top ?? 0) + (r.height || 0))) * 10) / 10 };`,
    `    const styles = {};`,
    `    for (const p of cfg.props) {`,
    `      const val = cs ? (p.startsWith("--") ? cs.getPropertyValue(p) : (cs.getPropertyValue(toKebab(p)) || cs[p] || "")) : "";`,
    `      styles[p] = String(val || "").trim();`,
    `    }`,
    `    const hidden = Boolean((cs && (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0")) || (rect.width === 0 && rect.height === 0));`,
    `    return { matched: true, rect, styles, hidden };`,
    `  };`,
    `  const els = resolveSel(cfg.sel);`,
    `  if (cfg.all) return els.map(inspectEl);`,
    `  if (els.length === 0) return { matched: false, rect: null, styles: {}, hidden: true };`,
    `  return inspectEl(els[0]);`,
    `};`,
    `const __egoWrapPage = (rawPage) => {`,
    `  if (!rawPage || (typeof rawPage !== "object" && typeof rawPage !== "function")) return rawPage;`,
    `  if (__egoWrappedPages.has(rawPage)) return __egoWrappedPages.get(rawPage);`,
    `  __egoAttachDiagSync(rawPage);`,
    `  let __egoLastUrl = "";`,
    `  const __egoRefreshUrl = async () => {`,
    `    try {`,
    `      if (typeof rawPage.url === "function") {`,
    `        const u = await rawPage.url();`,
    `        if (typeof u === "string" && u) __egoLastUrl = u;`,
    `      } else if (typeof rawPage.evaluate === "function") {`,
    `        const u = await rawPage.evaluate(() => String(location.href || ""));`,
    `        if (typeof u === "string" && u) __egoLastUrl = u;`,
    `      }`,
    `    } catch {}`,
    `    return __egoLastUrl;`,
    `  };`,
    `  const proxy = new Proxy(rawPage, {`,
    `    get(target, prop) {`,
    `      if (prop === "__egoRawPage") return target;`,
    `      if (prop === "on" && typeof target.on !== "function") {`,
    `        return () => { throw new TypeError("ego-browser page does not expose Playwright EventEmitter page.on(); inspect (await page.audit()).observedOrigins / failedRequests / consoleErrors instead."); };`,
    `      }`,
    `      if (prop === "url") {`,
    `        return () => {`,
    `          if (typeof target.url === "function") {`,
    `            try {`,
    `              const direct = target.url();`,
    `              if (typeof direct === "string") { if (direct) __egoLastUrl = direct; return direct; }`,
    `              if (direct && typeof direct.then === "function") {`,
    `                direct.then((u) => { if (typeof u === "string" && u) __egoLastUrl = u; }).catch(() => {});`,
    `                if (__egoLastUrl) return __egoLastUrl;`,
    `                return direct;`,
    `              }`,
    `            } catch {}`,
    `          }`,
    `          return __egoLastUrl;`,
    `        };`,
    `      }`,
    `      if (prop === "goBack" || prop === "goForward" || prop === "reload") {`,
    `        return async (navOpts) => {`,
    `          if (typeof target[prop] === "function") { const r = await target[prop](navOpts); await __egoRefreshUrl(); return r; }`,
    `          if (typeof target.evaluate === "function") {`,
    `            if (prop === "goBack") await target.evaluate(() => history.back());`,
    `            else if (prop === "goForward") await target.evaluate(() => history.forward());`,
    `            else await target.evaluate(() => location.reload());`,
    `            await new Promise((r) => setTimeout(r, 120));`,
    `            await __egoRefreshUrl();`,
    `            return { ok: true, url: __egoLastUrl };`,
    `          }`,
    `          throw new TypeError("page." + String(prop) + "() unavailable on current ego page");`,
    `        };`,
    `      }`,
    `      if (prop === "goto" && typeof target.goto === "function") {`,
    `        return async (url, gotoOpts) => {`,
    `          try { const res = await target.goto(url, gotoOpts); if (typeof url === "string") __egoLastUrl = url; await __egoRefreshUrl(); return res; } catch (err) {`,
    `            const msg = String(err && err.message ? err.message : err);`,
    `            if (gotoOpts && gotoOpts.waitUntil === "networkidle" && /time(?:d\\s*)?out/i.test(msg)) {`,
    `              const wrapped = new Error(msg + ' (Hint: waitUntil:"networkidle" never settles on pages holding open EventSource/SSE or WebSocket streams — retry with waitUntil:"load" or omit waitUntil.)');`,
    `              if (err && err.stack) wrapped.stack = err.stack;`,
    `              throw wrapped;`,
    `            }`,
    `            throw err;`,
    `          }`,
    `        };`,
    `      }`,
    `      if (prop === "setViewport" || prop === "setViewportSize") {`,
    `        return async (vpOpts) => {`,
    `          const o = vpOpts && typeof vpOpts === "object" ? vpOpts : {};`,
    `          const width = Math.floor(Number(o.width) || 0);`,
    `          const height = Math.floor(Number(o.height) || (width > 0 && width < 768 ? 812 : 800));`,
    `          if (width <= 0 || height <= 0) throw new Error("page." + String(prop) + "() requires positive { width, height }");`,
    `          const deviceScaleFactor = typeof o.deviceScaleFactor === "number" && Number.isFinite(o.deviceScaleFactor) && o.deviceScaleFactor > 0 ? o.deviceScaleFactor : 1;`,
    `          const mobile = typeof o.mobile === "boolean" ? o.mobile : false;`,
    `          if (typeof target.setViewportSize === "function" && o.mobile === undefined && o.deviceScaleFactor === undefined) {`,
    `            await target.setViewportSize({ width, height });`,
    `          } else if (typeof target.cdp === "function") {`,
    `            await target.cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor, mobile });`,
    `          } else if (prop === "setViewportSize" && typeof target.setViewportSize === "function") {`,
    `            await target.setViewportSize({ width, height });`,
    `          } else if (typeof target.setViewport === "function") {`,
    `            await target.setViewport({ width, height, deviceScaleFactor, mobile });`,
    `          } else if (typeof target.setViewportSize === "function") {`,
    `            await target.setViewportSize({ width, height });`,
    `          } else {`,
    `            throw new Error("page." + String(prop) + "() requires page.cdp() or native viewport support");`,
    `          }`,
    `          if (typeof target.evaluate === "function") {`,
    `            try { await target.evaluate(() => new Promise((r) => (typeof requestAnimationFrame === "function" ? requestAnimationFrame(() => requestAnimationFrame(r)) : setTimeout(r, 16)))); } catch {}`,
    `          }`,
    `          return { width, height, deviceScaleFactor, mobile };`,
    `        };`,
    `      }`,
    `      if (prop === "audit") {`,
    `        return async (opts = {}) => {`,
    `          if (typeof target.evaluate !== "function") throw new Error("page.audit() requires page.evaluate()");`,
    `          const o = opts && typeof opts === "object" ? opts : {};`,
    `          const cfg = { selector: typeof o.selector === "string" && o.selector.trim() ? o.selector.trim() : null, maxElements: Math.max(1, Math.min(200, Math.floor(Number(o.maxElements) || 60))), includeHidden: o.includeHidden === true, checkLayout: o.checkLayout !== false, interactiveSelector: __EGO_AUDIT_INTERACTIVE_SEL__ };`,
    `          let origVp = null;`,
    `          if (Array.isArray(o.viewports) && o.viewports.length > 0) {`,
    `            try {`,
    `              const cur = typeof target.viewportSize === "function" ? target.viewportSize() : null;`,
    `              if (cur && cur.width > 0 && cur.height > 0) {`,
    `                origVp = { width: Math.floor(cur.width), height: Math.floor(cur.height) };`,
    `              } else {`,
    `                const measured = await target.evaluate(() => ({ width: Number(window.innerWidth || document.documentElement?.clientWidth || 1280), height: Number(window.innerHeight || document.documentElement?.clientHeight || 800) }));`,
    `                if (measured && measured.width > 0 && measured.height > 0) origVp = { width: Math.floor(measured.width), height: Math.floor(measured.height) };`,
    `              }`,
    `            } catch {}`,
    `          }`,
    `          const snap = await target.evaluate(__egoAuditInPage, cfg);`,
    `          let viewportAudits;`,
    `          if (Array.isArray(o.viewports) && o.viewports.length > 0) {`,
    `            viewportAudits = [];`,
    `            try {`,
    `              for (const rawVp of o.viewports.slice(0, 8)) {`,
    `                const vpObj = typeof rawVp === "number" ? { width: rawVp } : (rawVp && typeof rawVp === "object" ? rawVp : null);`,
    `                if (!vpObj) continue;`,
    `                const w = Math.floor(Number(vpObj.width) || 0);`,
    `                const h = Math.floor(Number(vpObj.height) || (w > 0 && w < 768 ? 812 : 800));`,
    `                if (w <= 0 || h <= 0) continue;`,
    `                const vpMobile = typeof vpObj.mobile === "boolean" ? vpObj.mobile : false;`,
    `                const vpScale = typeof vpObj.deviceScaleFactor === "number" && Number.isFinite(vpObj.deviceScaleFactor) && vpObj.deviceScaleFactor > 0 ? vpObj.deviceScaleFactor : undefined;`,
    `                await proxy.setViewport({ width: w, height: h, mobile: vpMobile, ...(vpScale !== undefined ? { deviceScaleFactor: vpScale } : {}) });`,
    `                const vpSnap = await target.evaluate(__egoAuditInPage, cfg);`,
    `                const name = typeof vpObj.name === "string" && vpObj.name.trim() ? vpObj.name.trim() : (w + "x" + h);`,
    `                viewportAudits.push({`,
    `                  name,`,
    `                  viewport: { width: w, height: h },`,
    `                  overflowX: Number(vpSnap?.overflowX || 0),`,
    `                  maxScrollY: Number(vpSnap?.maxScrollY || 0),`,
    `                  collisionCount: Number(vpSnap?.collisionCount || 0),`,
    `                  layoutCollisions: Array.isArray(vpSnap?.layoutCollisions) ? vpSnap.layoutCollisions : [],`,
    `                  occlusions: Array.isArray(vpSnap?.occlusions) ? vpSnap.occlusions : [],`,
    `                  elementCount: Number(vpSnap?.elementCount || 0),`,
    `                });`,
    `              }`,
    `            } finally {`,
    `              if (origVp && origVp.width > 0 && origVp.height > 0) {`,
    `                try { await proxy.setViewport({ width: origVp.width, height: origVp.height, mobile: false }); } catch {}`,
    `              }`,
    `            }`,
    `          }`,
    `          const errs = await __egoCollectPageErrors([target]);`,
    `          const consoleErrors = errs.filter((e) => e && e.kind === "console.error").map((e) => String(e.message || ""));`,
    `          const failedRequests = errs.filter((e) => e && e.kind === "network").map((e) => ({ ...(e.url ? { url: e.url } : {}), ...(e.status !== undefined ? { status: e.status } : {}), ...(e.method ? { method: e.method } : {}), ...(e.failure ? { failure: e.failure } : {}), message: String(e.message || "") }));`,
    `          return { ...(snap && typeof snap === "object" ? snap : { ok: true }), ...(viewportAudits ? { viewportAudits } : {}), consoleErrors, failedRequests, pageErrors: errs };`,
    `        };`,
    `      }`,
    `      if (prop === "styles") {`,
    `        return async (sel, propsArg, optsArg) => {`,
    `          if (typeof target.evaluate !== "function") throw new Error("page.styles() requires page.evaluate()");`,
    `          let props = Array.isArray(propsArg) && propsArg.length > 0 ? propsArg.map(String) : __EGO_DEFAULT_STYLE_PROPS__;`,
    `          let opts = optsArg && typeof optsArg === "object" ? optsArg : {};`,
    `          if (!Array.isArray(propsArg) && propsArg && typeof propsArg === "object") { opts = propsArg; props = __EGO_DEFAULT_STYLE_PROPS__; }`,
    `          return await target.evaluate(__egoStylesInPage, { sel: String(sel ?? ""), props, all: opts.all === true });`,
    `        };`,
    `      }`,
    `      if (prop === "fill") {`,
    `        return async (sel, val, opts) => {`,
    `          const strVal = String(val ?? "");`,
    `          if (typeof target.fill !== "function") throw new Error("page.fill() requires native fill()");`,
    `          try {`,
    `            return opts !== undefined ? await target.fill(sel, strVal, opts) : await target.fill(sel, strVal);`,
    `          } catch (err) {`,
    `            const msg = String(err && err.message ? err.message : err);`,
    `            if (!/not connected|detached from|verifyFillOutcome|execution context was destroyed/i.test(msg)) throw err;`,
    `            if (typeof target.evaluate !== "function") throw err;`,
    `            const rec = await target.evaluate(({ sel: s, val: v }) => {`,
    `              const el = document.querySelector(s);`,
    `              if (!el) return { found: false };`,
    `              const isCe = Boolean(el.isContentEditable === true || el.getAttribute?.("contenteditable") === "" || String(el.getAttribute?.("contenteditable") || "").toLowerCase() === "true");`,
    `              const cur = isCe && el.tagName !== "INPUT" && el.tagName !== "TEXTAREA" ? String(el.textContent ?? "") : String(el.value ?? "");`,
    `              if (cur === v) return { found: true, alreadyMatched: true };`,
    `              if (isCe && el.tagName !== "INPUT" && el.tagName !== "TEXTAREA") {`,
    `                el.textContent = v;`,
    `              } else {`,
    `                const proto = el.tagName === "TEXTAREA" ? (typeof HTMLTextAreaElement !== "undefined" ? HTMLTextAreaElement.prototype : null) : (typeof HTMLInputElement !== "undefined" ? HTMLInputElement.prototype : null);`,
    `                const desc = proto ? Object.getOwnPropertyDescriptor(proto, "value") : null;`,
    `                if (desc && typeof desc.set === "function") desc.set.call(el, v);`,
    `                else el.value = v;`,
    `              }`,
    `              try { el.dispatchEvent(typeof InputEvent === "function" ? new InputEvent("input", { bubbles: true, data: v, inputType: "insertText" }) : new Event("input", { bubbles: true })); } catch { el.dispatchEvent(new Event("input", { bubbles: true })); }`,
    `              el.dispatchEvent(new Event("change", { bubbles: true }));`,
    `              return { found: true, updated: true };`,
    `            }, { sel: String(sel ?? ""), val: strVal });`,
    `            if (!rec || !rec.found) throw err;`,
    `            return undefined;`,
    `          }`,
    `        };`,
    `      }`,
    `      if (prop === "fillReact") {`,
    `        return async (sel, val, opts = {}) => {`,
    `          if (typeof target.evaluate !== "function") throw new Error("page.fillReact() requires page.evaluate()");`,
    `          const strVal = String(val ?? "");`,
    `          const doBlur = !(opts && typeof opts === "object" && opts.blur === false);`,
    `          const res = await target.evaluate(({ sel: s, val: v, blur: b }) => {`,
    `            const el = document.querySelector(s);`,
    `            if (!el) return { ok: false, found: false, error: "Selector not found: " + s };`,
    `            try { el.focus?.(); } catch {}`,
    `            const tag = String(el.tagName || "").toLowerCase();`,
    `            const prevVal = String(el.value ?? "");`,
    `            const isCe = Boolean(el.isContentEditable === true || el.getAttribute?.("contenteditable") === "" || String(el.getAttribute?.("contenteditable") || "").toLowerCase() === "true");`,
    `            if (isCe && tag !== "input" && tag !== "textarea" && tag !== "select") {`,
    `              el.textContent = v;`,
    `            } else {`,
    `              const proto = tag === "textarea" ? (typeof HTMLTextAreaElement !== "undefined" ? HTMLTextAreaElement.prototype : null) : (tag === "select" ? (typeof HTMLSelectElement !== "undefined" ? HTMLSelectElement.prototype : null) : (typeof HTMLInputElement !== "undefined" ? HTMLInputElement.prototype : null));`,
    `              const desc = proto ? Object.getOwnPropertyDescriptor(proto, "value") : null;`,
    `              if (desc && typeof desc.set === "function") desc.set.call(el, v);`,
    `              else el.value = v;`,
    `              try { const tracker = el._valueTracker; if (tracker && typeof tracker.setValue === "function") tracker.setValue(prevVal); } catch {}`,
    `            }`,
    `            try { el.dispatchEvent(typeof InputEvent === "function" ? new InputEvent("input", { bubbles: true, cancelable: true, data: v, inputType: "insertText" }) : new Event("input", { bubbles: true })); } catch { el.dispatchEvent(new Event("input", { bubbles: true })); }`,
    `            el.dispatchEvent(new Event("change", { bubbles: true }));`,
    `            if (b) { try { el.dispatchEvent(new Event("blur", { bubbles: true })); } catch {} }`,
    `            const cur = isCe && tag !== "input" && tag !== "textarea" && tag !== "select" ? String(el.textContent ?? "") : String(el.value ?? "");`,
    `            return { ok: true, found: true, filled: true, matched: cur === v, tag, valueLength: cur.length };`,
    `          }, { sel: String(sel ?? ""), val: strVal, blur: doBlur });`,
    `          if (!res || !res.found) throw new Error(res?.error || ("fillReact: selector not found: " + String(sel ?? "")));`,
    `          return res;`,
    `        };`,
    `      }`,
    `      const v = Reflect.get(target, prop, target);`,
    `      return typeof v === "function" ? v.bind(target) : v;`,
    `    },`,
    `  });`,
    `  __egoWrappedPages.set(rawPage, proxy);`,
    `  return proxy;`,
    `};`,
    `const __egoWrapTask = (rawTask) => {`,
    `  if (!rawTask || (typeof rawTask !== "object" && typeof rawTask !== "function")) return rawTask;`,
    `  return new Proxy(rawTask, {`,
    `    get(target, prop) {`,
    `      if (prop === "page" || prop === "newPage" || prop === "adopt") {`,
    `        const orig = Reflect.get(target, prop, target);`,
    `        if (typeof orig !== "function") return orig;`,
    `        return (...args) => {`,
    `          const res = orig.apply(target, args);`,
    `          if (res && typeof res.then === "function") {`,
    `            return res.then(async (p) => { await __egoAttachDiagAsync(p); return __egoWrapPage(p); });`,
    `          }`,
    `          return __egoWrapPage(res);`,
    `        };`,
    `      }`,
    `      const v = Reflect.get(target, prop, target);`,
    `      return typeof v === "function" ? v.bind(target) : v;`,
    `    },`,
    `  });`,
    `};`,
    `if (page) {`,
    `  await __egoAttachDiagAsync(page);`,
    `}`,
    `const __egoWrappedTask = __egoWrapTask(task);`,
    `const __egoWrappedPage = __egoWrapPage(page);`,
    `const __egoReturn = await (async (task, page) => {`,
    String(jsBody ?? ""),
    `})(__egoWrappedTask, __egoWrappedPage);`,
    `let __egoShot = (__egoReturn && typeof __egoReturn === "object" && typeof __egoReturn.screenshotPath === "string")`,
    `  ? __egoReturn.screenshotPath`,
    `  : (__egoReturn && typeof __egoReturn === "object" && typeof __egoReturn.screenshot === "string" ? __egoReturn.screenshot : undefined);`,
    `if (!__egoShot && __EGO_SCREENSHOT__ && page && typeof page.screenshot === "function") {`,
    `  const __targetShot = typeof __EGO_SCREENSHOT__ === "string" ? __EGO_SCREENSHOT__ : undefined;`,
    `  const __shotRes = __targetShot ? await page.screenshot({ path: __targetShot }) : await page.screenshot();`,
    `  if (typeof __shotRes === "string" && __shotRes) {`,
    `    __egoShot = __shotRes;`,
    `  } else if (__targetShot) {`,
    `    if ((Buffer.isBuffer(__shotRes) || __shotRes instanceof Uint8Array) && __shotRes.length > 0) {`,
    `      try { const __fs = await import("node:fs"); if (!__fs.existsSync(__targetShot)) __fs.writeFileSync(__targetShot, __shotRes); } catch {}`,
    `    }`,
    `    __egoShot = __targetShot;`,
    `  } else if (__shotRes && typeof __shotRes === "object" && typeof __shotRes.path === "string") {`,
    `    __egoShot = __shotRes.path;`,
    `  }`,
    `}`,
    `const __egoPageErrors = await __egoCollectPageErrors(__egoTrackedPages.length > 0 ? __egoTrackedPages : (page ? [page] : []));`,
    `let __egoLiveUrl = null;`,
    `if (page && typeof page.url === "function") {`,
    `  try { const __u = await Promise.resolve(page.url()); if (typeof __u === "string" && __u) __egoLiveUrl = __u; } catch {}`,
    `}`,
    `const __egoMeta = {`,
    `  spaceId: task?.spaceId ?? (__egoReturn && typeof __egoReturn === "object" ? (__egoReturn.spaceId ?? __egoReturn.taskSpaceId ?? null) : null) ?? __EGO_SAVED_SPACE__ ?? null,`,
    `  pageLabel: page?.label ?? (__egoReturn && typeof __egoReturn === "object" ? (__egoReturn.pageLabel ?? __egoReturn.page ?? null) : null) ?? __EGO_SAVED_PAGE__ ?? null,`,
    `  url: __egoLiveUrl ?? (__egoReturn && typeof __egoReturn === "object" && typeof __egoReturn.url === "string" ? __egoReturn.url : null),`,
    `  screenshotPath: __egoShot ?? null,`,
    `  value: __egoReturn === undefined ? null : __egoReturn,`,
    `  pageErrors: __egoPageErrors,`,
    `};`,
    `process.stdout.write("\\n" + __EGO_SENTINEL__ + JSON.stringify(__egoMeta) + "\\n");`,
  ].join("\n");
}

function tryParseTrailingJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {}
  const lines = trimmed.split(/\r?\n/).reverse();
  for (const line of lines) {
    const t = line.trim();
    if (!t || (t[0] !== "{" && t[0] !== "[")) continue;
    try {
      return JSON.parse(t);
    } catch {}
  }
  return undefined;
}

export async function runEgoBrowser(
  jsBody: string | ((...args: any[]) => unknown),
  opts: EgoRunOptions,
  sharedStore: CodemodeSharedStore,
  signal?: AbortSignal,
): Promise<EgoRunResult> {
  const bin = (typeof opts.bin === "string" && opts.bin.trim() ? opts.bin.trim() : undefined) ?? detectEgoBrowserBin();
  if (!bin) {
    return {
      ok: false,
      spaceId: null,
      pageLabel: null,
      output: "",
      exitCode: null,
      consoleErrors: [],
      failedRequests: [],
      error: "ego-browser CLI not found on PATH (install ego-browser or set JEITO_EGO_BIN)",
    };
  }

  const saved = getEgoState(sharedStore);
  const effectiveSpace = opts.space !== undefined ? opts.space : (saved.spaceId ?? null);
  const explicitPageName = typeof opts.page === "string" && opts.page.trim() ? opts.page.trim() : undefined;
  const effectivePage = explicitPageName ?? (saved.pageLabel ?? "p1");
  const priorTabState = saved.tabs?.[effectivePage];
  const targetNativeLabel = priorTabState?.pageLabel ?? effectivePage;
  const serverName = typeof opts.serverName === "string" && opts.serverName.trim()
    ? opts.serverName.trim()
    : saved.serverName;
  let screenshotOpt: boolean | string = opts.screenshot ?? false;
  if (screenshotOpt === true) {
    screenshotOpt = join(tmpdir(), `jeito-ego-shot-${Date.now()}-${randomUUID().slice(0, 8)}.png`);
  } else if (typeof screenshotOpt === "string") {
    const shotCheck = validateScreenshotPath(screenshotOpt, opts.cwd);
    if (!shotCheck.ok) {
      return {
        ok: false,
        spaceId: effectiveSpace,
        pageLabel: effectivePage,
        output: "",
        exitCode: null,
        consoleErrors: [],
        failedRequests: [],
        error: shotCheck.error,
      };
    }
    screenshotOpt = shotCheck.path;
  }
  const timeoutMs = Math.max(1000, Math.min(300_000, Math.floor(Number(opts.timeoutMs) || EGO_DEFAULT_TIMEOUT_MS)));

  const compiledBody = compileEgoRunCode(jsBody, { isFn: opts.isFn, data: opts.data });
  const script = buildEgoWrapperScript(compiledBody, {
    space: effectiveSpace,
    pageLabel: effectivePage,
    targetNativeLabel,
    explicitPage: Boolean(explicitPageName),
    screenshot: screenshotOpt,
  });
  const cliArgs: string[] = [];
  if (serverName) {
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(serverName)) {
      return {
        ok: false,
        spaceId: effectiveSpace,
        pageLabel: effectivePage,
        output: "",
        exitCode: null,
        consoleErrors: [],
        failedRequests: [],
        error: `Invalid ego serverName '${serverName}'`,
      };
    }
    cliArgs.push(`--ego-server-name=${serverName}`);
  }
  cliArgs.push("nodejs");

  const procRes = await new Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; spawnError?: string }>((resolvePromise) => {
    let settled = false;
    let timedOut = false;
    let stdout = "";
    let stderr = "";
    const maxBuf = 4 * 1024 * 1024;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin, cliArgs, {
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
    } catch (err) {
      resolvePromise({ exitCode: null, stdout: "", stderr: "", timedOut: false, spawnError: err instanceof Error ? err.message : String(err) });
      return;
    }

    const killTree = () => {
      try {
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {}
    };

    const finish = (code: number | null, spawnError?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolvePromise({ exitCode: code, stdout, stderr, timedOut, ...(spawnError ? { spawnError } : {}) });
    };

    const onAbort = () => { timedOut = true; killTree(); finish(null, "ego.run aborted"); };
    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
      finish(null, `ego.run timed out after ${timeoutMs}ms`);
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (stdout.length >= maxBuf) return;
      const s = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      stdout += stdout.length + s.length > maxBuf ? s.slice(0, maxBuf - stdout.length) : s;
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderr.length >= maxBuf) return;
      const s = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      stderr += stderr.length + s.length > maxBuf ? s.slice(0, maxBuf - stderr.length) : s;
    });

    child.once("error", (err) => finish(null, err.message));
    child.once("close", (code) => finish(code));

    try {
      child.stdin?.on("error", () => {});
      child.stdin?.end(script, "utf8");
    } catch {}
  });

  if (procRes.spawnError) {
    return {
      ok: false,
      spaceId: effectiveSpace,
      pageLabel: effectivePage,
      output: redactSecretsText(procRes.stdout.trim()),
      stderr: procRes.stderr.trim() ? redactSecretsText(procRes.stderr.trim()) : undefined,
      exitCode: procRes.exitCode,
      consoleErrors: [],
      failedRequests: [],
      error: redactSecretsText(procRes.spawnError),
    };
  }

  // Extract trailing __JEITO_EGO_META__ sentinel line from stdout first, then stderr
  // (real ego-browser 0.6.4.23 routes console.log and process.stdout.write to stderr).
  type EgoParsedMeta = {
    spaceId?: number | string | null;
    pageLabel?: string | null;
    url?: string | null;
    screenshotPath?: string | null;
    value?: unknown;
    pageErrors?: unknown[];
  };
  const extractMetaFromStream = (raw: string): { meta?: EgoParsedMeta; clean: string } => {
    const lines = raw.split(/\r?\n/);
    let found: EgoParsedMeta | undefined;
    const kept: string[] = [];
    for (const line of lines) {
      const idx = line.indexOf(EGO_META_SENTINEL);
      if (idx >= 0) {
        const before = line.slice(0, idx);
        if (before) kept.push(before);
        const rawJson = line.slice(idx + EGO_META_SENTINEL.length).trim();
        try {
          found = JSON.parse(rawJson);
        } catch {}
      } else {
        kept.push(line);
      }
    }
    return { meta: found, clean: kept.join("\n").trim() };
  };

  const stdoutParsed = extractMetaFromStream(procRes.stdout);
  const stderrParsed = extractMetaFromStream(procRes.stderr);
  const metaFromStderr = !stdoutParsed.meta && Boolean(stderrParsed.meta);
  const meta = stdoutParsed.meta ?? stderrParsed.meta;
  const rawCleanOutput = stdoutParsed.clean || (metaFromStderr ? stderrParsed.clean : "");
  const rawCleanStderr = metaFromStderr ? "" : stderrParsed.clean;
  const outNoticeCheck = stripEgoUpdateNotices(rawCleanOutput);
  const errNoticeCheck = stripEgoUpdateNotices(rawCleanStderr);
  const sawUpdateNotice = outNoticeCheck.hadNotice || errNoticeCheck.hadNotice;
  const alreadyShownNotice = saved.updateNoticeShown === true;
  const cleanOutput = alreadyShownNotice ? outNoticeCheck.cleaned : rawCleanOutput;
  const cleanStderr = alreadyShownNotice ? errNoticeCheck.cleaned : rawCleanStderr;
  const stderrCleanForError = alreadyShownNotice ? stripEgoUpdateNotices(stderrParsed.clean).cleaned : stderrParsed.clean;
  const parsedValue = meta && meta.value !== null && meta.value !== undefined
    ? meta.value
    : (tryParseTrailingJson(cleanOutput) ?? tryParseTrailingJson(stderrCleanForError));
  const resolvedSpaceId = meta?.spaceId ?? effectiveSpace ?? null;
  const resolvedNativeLabel = (typeof meta?.pageLabel === "string" && meta.pageLabel) ? meta.pageLabel : targetNativeLabel;
  const resolvedPageLabel = resolvedNativeLabel;
  const resolvedUrl = typeof meta?.url === "string" && meta.url.trim()
    ? redactSecretsText(meta.url.trim())
    : (parsedValue && typeof parsedValue === "object" && !Array.isArray(parsedValue) && typeof (parsedValue as Record<string, unknown>).url === "string"
        ? redactSecretsText(String((parsedValue as Record<string, unknown>).url))
        : priorTabState?.url);

  // Persist spaceId, pageLabel, per-tab state, and any saved @eN ref map into cm-store.json automatically across calls
  if (resolvedSpaceId !== null || resolvedPageLabel) {
    const nowTs = Date.now();
    const tabKey = explicitPageName ?? (saved.pageLabel || resolvedPageLabel || "main");
    const nextTabs: Record<string, EgoTabState> = {
      ...(saved.tabs ?? {}),
      [tabKey]: {
        ...(saved.tabs?.[tabKey] ?? {}),
        pageLabel: resolvedNativeLabel,
        ...(resolvedUrl ? { url: resolvedUrl } : {}),
        updatedAt: nowTs,
      },
    };
    const persistedDefaultPageLabel = opts.preserveDefaultPage && saved.pageLabel
      ? saved.pageLabel
      : (explicitPageName ?? (saved.pageLabel && saved.tabs?.[saved.pageLabel] ? saved.pageLabel : resolvedPageLabel));
    sharedStore.set(EGO_STORE_KEY, {
      ...(resolvedSpaceId !== null ? { spaceId: resolvedSpaceId } : {}),
      ...(persistedDefaultPageLabel ? { pageLabel: persistedDefaultPageLabel } : {}),
      ...(serverName ? { serverName } : {}),
      ...(saved.refs ? { refs: saved.refs } : {}),
      tabs: nextTabs,
      ...(saved.baselinesByUrl ? { baselinesByUrl: saved.baselinesByUrl } : {}),
      ...(alreadyShownNotice || sawUpdateNotice ? { updateNoticeShown: true } : {}),
      updatedAt: nowTs,
    });
  } else if (sawUpdateNotice && !alreadyShownNotice) {
    sharedStore.set(EGO_STORE_KEY, {
      ...saved,
      updateNoticeShown: true,
      updatedAt: Date.now(),
    });
  }

  let screenshotPath = typeof meta?.screenshotPath === "string" && meta.screenshotPath ? meta.screenshotPath : undefined;
  if (!screenshotPath && parsedValue && typeof parsedValue === "object" && !Array.isArray(parsedValue)) {
    const rec = parsedValue as Record<string, unknown>;
    if (typeof rec.screenshotPath === "string" && rec.screenshotPath) screenshotPath = rec.screenshotPath;
    else if (typeof rec.screenshot === "string" && rec.screenshot) screenshotPath = rec.screenshot;
  }

  let imageBlock: EgoImageBlock | undefined;
  let screenshotError: string | undefined;
  let verifiedScreenshotPath: string | undefined;
  if (screenshotPath) {
    const shotRes = readScreenshotBlock(screenshotPath, opts.cwd);
    if (shotRes.ok) {
      imageBlock = shotRes.block;
      verifiedScreenshotPath = shotRes.resolvedPath;
    } else {
      screenshotError = shotRes.error;
    }
  }
  const ok = !procRes.timedOut && procRes.exitCode === 0 && !screenshotError;

  const rawPageErrors = Array.isArray(meta?.pageErrors) ? meta.pageErrors : [];
  const pageErrors: EgoPageError[] = [];
  for (const item of rawPageErrors.slice(-EGO_DIAG_RING_MAX)) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const kindRaw = String(rec.kind ?? "error");
    const kind: EgoPageError["kind"] =
      kindRaw === "unhandledrejection" || kindRaw === "console.error" || kindRaw === "network"
        ? kindRaw
        : "error";
    const rawMsg = redactSecretsText(String(rec.message ?? "").trim());
    const message = rawMsg.length > 500 ? `${rawMsg.slice(0, 497)}...` : rawMsg;
    if (!message) continue;
    const source = typeof rec.source === "string" && rec.source.trim()
      ? redactSecretsText(rec.source.trim())
      : undefined;
    const url = typeof rec.url === "string" && rec.url.trim()
      ? redactSecretsText(rec.url.trim())
      : undefined;
    const method = typeof rec.method === "string" && rec.method.trim()
      ? rec.method.trim().toUpperCase()
      : undefined;
    const failure = typeof rec.failure === "string" && rec.failure.trim()
      ? redactSecretsText(rec.failure.trim())
      : undefined;
    const status = typeof rec.status === "number" && Number.isFinite(rec.status) ? rec.status : undefined;
    const timestamp = typeof rec.timestamp === "number" && Number.isFinite(rec.timestamp) ? rec.timestamp : undefined;
    if (
      (kind === "network" && status === 404 && /(?:^|\/)favicon\.ico(?:[?#].*)?$/i.test(url ?? rawMsg))
      || (kind === "console.error" && ((source && /(?:^|\/)favicon\.ico(?:[?#].*)?$/i.test(source)) || (/favicon\.ico/i.test(rawMsg) && /\b404\b/i.test(rawMsg))))
    ) {
      continue;
    }
    pageErrors.push({
      kind,
      message,
      ...(source ? { source } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(url ? { url } : {}),
      ...(method ? { method } : {}),
      ...(failure ? { failure } : {}),
      ...(timestamp !== undefined ? { timestamp } : {}),
    });
  }
  const consoleErrors: string[] = pageErrors
    .filter((e) => e.kind === "console.error")
    .map((e) => e.message);
  const failedRequests: EgoFailedRequest[] = pageErrors
    .filter((e) => e.kind === "network")
    .map((e) => ({
      ...(e.url ? { url: e.url } : {}),
      ...(e.status !== undefined ? { status: e.status } : {}),
      ...(e.method ? { method: e.method } : {}),
      ...(e.failure ? { failure: e.failure } : {}),
      message: e.message,
      ...(e.timestamp !== undefined ? { timestamp: e.timestamp } : {}),
    }));
  const diagText = pageErrors.length > 0
    ? [
        `[pageErrors: ${pageErrors.length}]`,
        ...pageErrors.map((e) => {
          const srcPart = e.source ? ` (${e.source})` : "";
          const statusPart = e.status !== undefined ? ` [${e.status}]` : "";
          return `- [${e.kind}]${statusPart} ${e.message}${srcPart}`;
        }),
      ].join("\n")
    : undefined;

  const redactedValue = parsedValue !== undefined ? redactSecretsValue(parsedValue) : undefined;
  const redactedOutput = redactSecretsText(cleanOutput);
  const rawStderr = cleanStderr || (!ok && stderrCleanForError ? stderrCleanForError : "");
  const redactedStderr = rawStderr ? redactSecretsText(rawStderr) : undefined;
  const redactedError = !ok
    ? redactSecretsText(screenshotError || stderrCleanForError || `ego-browser exited with code ${procRes.exitCode}`)
    : undefined;

  return {
    ok,
    spaceId: resolvedSpaceId,
    pageLabel: resolvedPageLabel,
    ...(redactedValue !== undefined ? { value: redactedValue } : {}),
    output: redactedOutput,
    ...(redactedStderr ? { stderr: redactedStderr } : {}),
    exitCode: procRes.exitCode,
    ...(verifiedScreenshotPath ? { screenshotPath: verifiedScreenshotPath } : {}),
    ...(imageBlock ? { image: imageBlock } : {}),
    ...(pageErrors.length > 0 ? { pageErrors, text: diagText } : {}),
    consoleErrors,
    failedRequests,
    ...(redactedError ? { error: redactedError } : {}),
  };
}

const EGO_SENSITIVE_FIELD_RE_SRC =
  "/(?:pass(?:word|wd|w)?|pwd|secret|token|otp|one[-_]?time[-_]?code|api[-_]?key|auth|credential|cvv|cvc|ssn|pin|credit[-_]?card|card[-_]?(?:num(?:ber)?|no|pan|exp(?:ir(?:y|ation))?|code)|\\bcc-[a-z0-9-]+|[a-z0-9-]+-password)/i";
const EGO_IS_SENSITIVE_HELPER_JS = [
  `  const SENSITIVE_FIELD_RE = ${EGO_SENSITIVE_FIELD_RE_SRC};`,
  `  const isSensitiveEl = (el, inputType) => {`,
  `    if (!el) return false;`,
  `    const t = inputType ?? String(el.getAttribute?.("type") || el.type || "").toLowerCase();`,
  `    if (t === "password") return true;`,
  `    const probe = [el.getAttribute?.("name"), el.id, el.getAttribute?.("autocomplete"), el.getAttribute?.("aria-label"), el.getAttribute?.("placeholder"), el.getAttribute?.("data-testid")].filter(Boolean).join(" ");`,
  `    return SENSITIVE_FIELD_RE.test(probe);`,
  `  };`,
].join("\n");

// Shared viewport/media emulation helpers with real ego-browser page.cdp fallbacks.
// Note: mobile: false matches Playwright setViewportSize() semantics so Chromium honors
// exact CSS layout width (e.g. 375px) instead of expanding to 980px / shrink-to-fit.
const EGO_VIEWPORT_MEDIA_HELPERS_JS = [
  `async function __egoSetViewport(page, width, height, mobileOpt) {`,
  `  const w = Math.floor(Number(width) || 0);`,
  `  const h = Math.floor(Number(height) || (w > 0 && w <= 480 ? 844 : 800));`,
  `  if (w <= 0) return false;`,
  `  const mobileFlag = typeof mobileOpt === "boolean" ? mobileOpt : false;`,
  `  let applied = false;`,
  `  const raw = page && page.__egoRawPage ? page.__egoRawPage : page;`,
  `  if (typeof raw?.cdp === "function") {`,
  `    try {`,
  `      await raw.cdp("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: mobileFlag });`,
  `      applied = true;`,
  `    } catch {}`,
  `  } else if (typeof raw?.setViewportSize === "function") {`,
  `    await raw.setViewportSize({ width: w, height: h });`,
  `    applied = true;`,
  `  } else if (typeof raw?.setViewport === "function") {`,
  `    await raw.setViewport({ width: w, height: h, deviceScaleFactor: 1, mobile: mobileFlag });`,
  `    applied = true;`,
  `  } else if (raw === page && typeof page.setViewport === "function") {`,
  `    try { await page.setViewport({ width: w, height: h, deviceScaleFactor: 1, mobile: mobileFlag }); applied = true; } catch {}`,
  `  } else if (raw === page && typeof page.setViewportSize === "function") {`,
  `    try { await page.setViewportSize({ width: w, height: h }); applied = true; } catch {}`,
  `  }`,
  `  if (applied && typeof page.evaluate === "function") {`,
  `    try { await page.evaluate(() => new Promise((r) => (typeof requestAnimationFrame === "function" ? requestAnimationFrame(() => requestAnimationFrame(r)) : setTimeout(r, 16)))); } catch {}`,
  `  }`,
  `  return applied;`,
  `}`,
  `async function __egoSetEmulatedMedia(page, opts) {`,
  `  const reducedMotion = opts && opts.reducedMotion ? opts.reducedMotion : null;`,
  `  const colorScheme = opts && opts.colorScheme ? opts.colorScheme : null;`,
  `  if (typeof page.emulateMedia === "function") {`,
  `    const media = {};`,
  `    if (reducedMotion) media.reducedMotion = reducedMotion;`,
  `    if (colorScheme) media.colorScheme = colorScheme;`,
  `    try { await page.emulateMedia(media); return true; } catch {}`,
  `  }`,
  `  if (typeof page.cdp === "function") {`,
  `    const features = [];`,
  `    if (reducedMotion) features.push({ name: "prefers-reduced-motion", value: reducedMotion });`,
  `    if (colorScheme) features.push({ name: "prefers-color-scheme", value: colorScheme });`,
  `    if (features.length > 0) {`,
  `      try { await page.cdp("Emulation.setEmulatedMedia", { features }); return true; } catch {}`,
  `    }`,
  `  }`,
  `  return false;`,
  `}`,
].join("\n");

// Shared 4-rule Same-Layer Semantic Visual Collision Oracle (<48 LOC, zero map-overlay false positives)
const EGO_LAYOUT_COLLISIONS_HELPER_JS = [
  `  const collectLayoutCollisions = (scanRoot, ctrlEntries, resolveSource, colOpts) => {`,
  `    const out = [];`,
  `    if (!scanRoot || typeof scanRoot.querySelectorAll !== "function") return out;`,
  `    const gcs = (el) => { try { return (typeof window !== "undefined" && typeof window.getComputedStyle === "function" ? window.getComputedStyle(el) : (typeof getComputedStyle === "function" ? getComputedStyle(el) : null)) || {}; } catch { return {}; } };`,
  `    const isMapOrPin = (el) => Boolean(el?.closest?.("canvas,.mapboxgl-canvas,.leaflet-container,.mapboxgl-marker,.leaflet-marker-icon,.maplibregl-marker,[data-map-pin],[data-pin],[data-marker]"));`,
  `    const effZ = (el) => { let c = el, z = 0; while (c && c !== document.body && c !== document.documentElement) { const s = gcs(c); if (s.position && s.position !== "static" && s.zIndex && s.zIndex !== "auto") { z = Number(s.zIndex) || 0; break; } c = c.parentElement; } return z; };`,
  `    const isVis = (el) => { const s = gcs(el); return s.display !== "none" && s.visibility !== "hidden" && (s.opacity === undefined || s.opacity === "" || Number(s.opacity) > 0.05); };`,
  `    const vw = (typeof window !== "undefined" && window.innerWidth) || document.documentElement?.clientWidth || 1280, vh = (typeof window !== "undefined" && window.innerHeight) || document.documentElement?.clientHeight || 800;`,
  `    const scrollY = Number((typeof window !== "undefined" && (window.scrollY ?? window.pageYOffset)) || 0);`,
  `    const docH = Math.max(vh, Number(document.documentElement?.scrollHeight || 0), Number(document.body?.scrollHeight || 0));`,
  `    const maxScrollY = Math.max(0, docH - vh);`,
  `    const isTransientScrollableBarOverlap = (overlay, hr, elTop, elBottom) => {`,
  `      if (!overlay || !hr) return false;`,
  `      const pos = String(gcs(overlay).position || "").toLowerCase();`,
  `      if (pos !== "fixed" && pos !== "sticky") return false;`,
  `      const hTop = Number(hr.top ?? hr.y ?? 0), hW = Number(hr.width || 0), hH = Number(hr.height || 0), hBot = Number(hr.bottom ?? (hTop + hH));`,
  `      if (hW < vw * 0.45) return false;`,
  `      if (hTop >= vh * 0.5) return ((elBottom + scrollY) - maxScrollY) <= hTop + 2;`,
  `      if (hBot <= vh * 0.5) return (elTop + scrollY) >= hBot - 2;`,
  `      return false;`,
  `    };`,
  `    for (const h of Array.from(scanRoot.querySelectorAll("h1,h2,h3,h4,[role='heading'],[data-title],label") || [])) {`,
  `      if (!h || !isVis(h) || typeof h.getBoundingClientRect !== "function") continue;`,
  `      const r = h.getBoundingClientRect(); if (r.width < 8 || r.height < 8 || !h.textContent?.trim()) continue;`,
  `      const rTop = Number(r.top ?? r.y ?? 0), rBot = Number(r.bottom ?? (rTop + r.height));`,
  `      const cx = (r.left ?? r.x ?? 0) + r.width / 2, cy = rTop + r.height / 2; if (cx < 0 || cy < 0 || cx >= vw || cy >= vh) continue;`,
  `      const hit = typeof document.elementFromPoint === "function" ? document.elementFromPoint(cx, cy) : null;`,
  `      if (hit && hit !== h && !h.contains?.(hit) && !hit.contains?.(h) && hit.tagName !== "CANVAS") {`,
  `        const hs = gcs(hit); const src = resolveSource?.(h)?.source;`,
  `        if ((hs.opacity === undefined || hs.opacity === "" || Number(hs.opacity) > 0.1) && hs.pointerEvents !== "none") {`,
  `          const hr = typeof hit?.getBoundingClientRect === "function" ? hit.getBoundingClientRect() : null;`,
  `          if (isTransientScrollableBarOverlap(hit, hr, rTop, rBot)) continue;`,
  `          out.push({ kind: "TEXT_OCCLUDED", target: h.textContent.trim().slice(0, 40), by: String(hit.tagName || "div").toLowerCase(), ...(src ? { source: src } : {}) });`,
  `        }`,
  `      }`,
  `    }`,
  `    const CTRL_SEL = 'button, a[href], input, select, textarea, [role="tab"], [role="button"]';`,
  `    const isCtrlEl = (el) => Boolean(el && (typeof el.matches === "function" ? el.matches(CTRL_SEL) : /^(BUTTON|A|INPUT|SELECT|TEXTAREA)$/i.test(String(el.tagName || "")) || el.getAttribute?.("role") === "tab" || el.getAttribute?.("role") === "button"));`,
  `    const descEl = (el) => { if (!el) return "unknown"; const tag = String(el.tagName || "div").toLowerCase(); const id = el.id ? "#" + el.id : ""; const cls = typeof el.className === "string" ? el.className.trim().split(/\\s+/).filter(Boolean).slice(0, 2).map((c) => "." + c).join("") : ""; return tag + id + cls; };`,
  `    const findOverlayEl = (hit, targetEl) => { let cur = hit; while (cur && cur !== document.body && cur !== document.documentElement) { if (cur.contains?.(targetEl)) break; const pos = String(gcs(cur).position || "").toLowerCase(); if (pos === "fixed" || pos === "sticky") return cur; cur = cur.parentElement; } return hit; };`,
  `    const rawCtrls = ctrlEntries && ctrlEntries.length > 0 ? ctrlEntries.filter((e) => isCtrlEl(e._el) && isVis(e._el) && !isMapOrPin(e._el)) : Array.from(scanRoot.querySelectorAll(CTRL_SEL) || []).filter((el) => el && isVis(el) && !isMapOrPin(el) && typeof el.getBoundingClientRect === "function").map((el, idx) => { const r = el.getBoundingClientRect(); const x = Number(r.left ?? r.x ?? 0), y = Number(r.top ?? r.y ?? 0), w = Number(r.width || 0), h = Number(r.height || 0); return { _el: el, ref: "@c" + (idx + 1), tag: String(el.tagName || "").toLowerCase(), text: String(el.textContent || el.getAttribute?.("aria-label") || "").trim().slice(0, 40), rect: { x, y, right: Number(r.right ?? (x + w)), bottom: Number(r.bottom ?? (y + h)), width: w, height: h }, source: resolveSource?.(el)?.source }; }).filter((e) => e.rect.width > 0 && e.rect.height > 0);`,
  `    const occludedRefs = new Set();`,
  `    if (colOpts && colOpts.checkControlOcclusion) {`,
  `      for (const c of rawCtrls) {`,
  `        if (!c || !c._el || !c.rect || c.rect.width < 2 || c.rect.height < 2) continue;`,
  `        const cx = c.rect.x + c.rect.width / 2, cy = c.rect.y + c.rect.height / 2;`,
  `        if (cx < 0 || cy < 0 || cx >= vw || cy >= vh) continue;`,
  `        const hit = typeof document.elementFromPoint === "function" ? document.elementFromPoint(cx, cy) : null;`,
  `        if (hit && hit !== c._el && !c._el.contains?.(hit) && !hit.contains?.(c._el) && hit.tagName !== "CANVAS") {`,
  `          if (String(hit.tagName || "").toUpperCase() === "LABEL" && c._el.id && hit.htmlFor === c._el.id) continue;`,
  `          const hs = gcs(hit);`,
  `          if ((hs.opacity === undefined || hs.opacity === "" || Number(hs.opacity) > 0.1) && hs.pointerEvents !== "none") {`,
  `            const overlay = findOverlayEl(hit, c._el);`,
  `            const hr = typeof overlay?.getBoundingClientRect === "function" ? overlay.getBoundingClientRect() : (typeof hit.getBoundingClientRect === "function" ? hit.getBoundingClientRect() : null);`,
  `            if (isTransientScrollableBarOverlap(overlay, hr, c.rect.y, c.rect.bottom)) continue;`,
  `            let overlapPx = Math.round(Math.min(c.rect.width, c.rect.height) * 10) / 10;`,
  `            if (hr) {`,
  `              const ox = Math.max(0, Math.min(c.rect.right, Number(hr.right ?? (Number(hr.left ?? hr.x ?? 0) + Number(hr.width || 0)))) - Math.max(c.rect.x, Number(hr.left ?? hr.x ?? 0)));`,
  `              const oy = Math.max(0, Math.min(c.rect.bottom, Number(hr.bottom ?? (Number(hr.top ?? hr.y ?? 0) + Number(hr.height || 0)))) - Math.max(c.rect.y, Number(hr.top ?? hr.y ?? 0)));`,
  `              if (ox > 0 && oy > 0) overlapPx = Math.round(Math.min(ox, oy) * 10) / 10;`,
  `            }`,
  `            const coveredBy = descEl(overlay);`,
  `            const target = c._el.id ? "#" + c._el.id : (c.ref + ":" + (c.text || c.tag));`,
  `            const src = c.source || resolveSource?.(c._el)?.source;`,
  `            if (c.ref) occludedRefs.add(c.ref);`,
  `            out.push({ kind: "CONTROL_OCCLUDED", target, coveredBy, by: coveredBy, overlapPx, ...(c.ref ? { ref: c.ref } : {}), ...(src ? { source: src } : {}) });`,
  `          }`,
  `        }`,
  `      }`,
  `      const fixedBottomBars = Array.from(scanRoot.querySelectorAll("footer,div,nav,aside,section") || []).filter((el) => { if (!el || !isVis(el) || typeof el.getBoundingClientRect !== "function") return false; const s = gcs(el); if (String(s.position || "").toLowerCase() !== "fixed" || s.pointerEvents === "none") return false; const r = el.getBoundingClientRect(); const top = Number(r.top ?? r.y ?? 0), h = Number(r.height || 0), w = Number(r.width || 0), bot = Number(r.bottom ?? (top + h)); return w >= vw * 0.45 && h >= 24 && top >= vh * 0.5 && bot >= vh - 4; });`,
  `      for (const bar of fixedBottomBars) {`,
  `        const br = bar.getBoundingClientRect(); const bTop = Number(br.top ?? br.y ?? 0), bLeft = Number(br.left ?? br.x ?? 0), bRight = Number(br.right ?? (bLeft + Number(br.width || 0)));`,
  `        for (const c of rawCtrls) {`,
  `          if (!c || !c._el || (c.ref && occludedRefs.has(c.ref)) || bar.contains?.(c._el)) continue;`,
  `          const ox = Math.max(0, Math.min(c.rect.right, bRight) - Math.max(c.rect.x, bLeft));`,
  `          const botAtMax = (c.rect.bottom + scrollY) - maxScrollY;`,
  `          if (ox >= 4 && botAtMax > bTop + 4) {`,
  `            const coveredBy = descEl(bar); const target = c._el.id ? "#" + c._el.id : (c.ref + ":" + (c.text || c.tag));`,
  `            if (c.ref) occludedRefs.add(c.ref);`,
  `            out.push({ kind: "CONTROL_OCCLUDED", target, coveredBy, by: coveredBy, overlapPx: Math.round((botAtMax - bTop) * 10) / 10, unreachableAtMaxScroll: true, ...(c.ref ? { ref: c.ref } : {}) });`,
  `          }`,
  `        }`,
  `      }`,
  `    }`,
  `    for (let i = 0; i < rawCtrls.length; i++) for (let j = i + 1; j < rawCtrls.length; j++) {`,
  `      const a = rawCtrls[i], b = rawCtrls[j];`,
  `      if (a._el.contains?.(b._el) || b._el.contains?.(a._el) || Math.abs(effZ(a._el) - effZ(b._el)) > 1) continue;`,
  `      const ix = Math.max(0, Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.x, b.rect.x)), iy = Math.max(0, Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.y, b.rect.y));`,
  `      const minA = Math.min(a.rect.width * a.rect.height, b.rect.width * b.rect.height);`,
  `      if (minA > 0 && (ix * iy) / minA > 0.12) out.push({ kind: "CONTROL_COLLISION", a: a.ref + ":" + (a.text || a.tag), b: b.ref + ":" + (b.text || b.tag), ...(a.source || b.source ? { source: a.source || b.source } : {}) });`,
  `    }`,
  `    const PIN_EXPLICIT_SEL = '[data-pin],[data-marker],[data-map-pin],.leaflet-marker-icon,.mapboxgl-marker,.maplibregl-marker';`,
  `    const pins = Array.from(scanRoot.querySelectorAll(PIN_EXPLICIT_SEL + ',[aria-label*="pin" i]') || []).filter((el) => el && isVis(el) && typeof el.getBoundingClientRect === "function" && (el.matches?.(PIN_EXPLICIT_SEL) || /\\b(?:map\\s+)?pins?\\b/i.test(String(el.getAttribute?.("aria-label") || "")))).map((el) => el.getBoundingClientRect()).filter((r) => r.width > 0 && r.height > 0);`,
  `    if (pins.length >= 4) for (const axis of ["x", "y"]) {`,
  `      const counts = new Map(); for (const p of pins) { const v = Number(p[axis] ?? (axis === "x" ? p.left : p.top) ?? 0); const b = Math.round(v / 4) * 4; counts.set(b, (counts.get(b) || 0) + 1); }`,
  `      const [coord, maxN] = Array.from(counts.entries()).sort((a, b) => b[1] - a[1])[0] || [0, 0];`,
  `      if (maxN / pins.length >= 0.8) out.push({ kind: "PIN_CLUSTER_COLLAPSE", axis, coordPx: coord, count: maxN, total: pins.length });`,
  `    }`,
  `    const rows = Array.from(scanRoot.querySelectorAll("[role='tablist'],[data-filter-bar],nav,header,div,ul") || []).map((c) => {`,
  `      if (!c || !isVis(c) || !c.children) return null;`,
  `      const btns = Array.from(c.children).filter((ch) => ch && isVis(ch) && typeof ch.getBoundingClientRect === "function" && (/^(BUTTON|A)$/.test(String(ch.tagName || "")) || ch.getAttribute?.("role") === "tab" || ch.getAttribute?.("role") === "button"));`,
  `      if (btns.length < 3) return null;`,
  `      const ys = btns.map((b) => { const br = b.getBoundingClientRect(); return Number(br.top ?? br.y ?? 0); }); if (Math.max(...ys) - Math.min(...ys) > 10) return null;`,
  `      return { el: c, labels: new Set(btns.map((b) => (b.textContent || "").replace(/\\s+/g, " ").trim().toLowerCase()).filter(Boolean)) };`,
  `    }).filter((r) => r && r.labels.size >= 3);`,
  `    for (let i = 0; i < rows.length; i++) for (let j = i + 1; j < rows.length; j++) {`,
  `      if (rows[i].el.contains?.(rows[j].el) || rows[j].el.contains?.(rows[i].el)) continue;`,
  `      const inter = Array.from(rows[i].labels).filter((l) => rows[j].labels.has(l)).length;`,
  `      const union = new Set([...rows[i].labels, ...rows[j].labels]).size;`,
  `      const src = resolveSource?.(rows[j].el)?.source;`,
  `      if (union > 0 && inter / union >= 0.6) out.push({ kind: "DUPLICATE_FILTER_ROW", overlap: Math.round((inter / union) * 100) + "%", labels: Array.from(rows[i].labels).slice(0, 5), ...(src ? { source: src } : {}) });`,
  `    }`,
  `    return out;`,
  `  };`,
].join("\n");

export const EGO_XRAY_INTERACTIVE_SELECTOR =
  'button, a, input, select, textarea, [role], [tabindex], [style*="pointer"]';

export function buildEgoXrayScript(options: {
  url?: string;
  selector?: string;
  viewportWidth?: number;
  viewportHeight?: number;
  maxElements?: number;
} = {}): string {
  const url = typeof options.url === "string" && options.url.trim() ? options.url.trim() : null;
  const selector = typeof options.selector === "string" && options.selector.trim() ? options.selector.trim() : null;
  const viewportWidth = typeof options.viewportWidth === "number" && Number.isFinite(options.viewportWidth) && options.viewportWidth > 0
    ? Math.floor(options.viewportWidth)
    : null;
  const viewportHeight = typeof options.viewportHeight === "number" && Number.isFinite(options.viewportHeight) && options.viewportHeight > 0
    ? Math.floor(options.viewportHeight)
    : null;
  const maxElements = Math.max(1, Math.min(200, Math.floor(Number(options.maxElements) || 80)));

  const cfg = JSON.stringify({
    url,
    selector,
    viewportWidth,
    viewportHeight,
    maxElements,
    interactiveSelector: EGO_XRAY_INTERACTIVE_SELECTOR,
  });

  return [
    `const __XRAY_CFG__ = ${cfg};`,
    `if (!page || typeof page.evaluate !== "function") {`,
    `  throw new Error("ego.xray() requires an active browser page");`,
    `}`,
    EGO_VIEWPORT_MEDIA_HELPERS_JS,
    `if (__XRAY_CFG__.viewportWidth) {`,
    `  const cur = typeof page.viewportSize === "function" ? page.viewportSize() : null;`,
    `  const vh = __XRAY_CFG__.viewportHeight || (cur && cur.height) || (__XRAY_CFG__.viewportWidth <= 480 ? 844 : 800);`,
    `  await __egoSetViewport(page, __XRAY_CFG__.viewportWidth, vh);`,
    `}`,
    `if (__XRAY_CFG__.url && typeof page.goto === "function") {`,
    `  try { await page.goto(__XRAY_CFG__.url, { waitUntil: "domcontentloaded" }); }`,
    `  catch { await page.goto(__XRAY_CFG__.url); }`,
    `  if (__XRAY_CFG__.viewportWidth) {`,
    `    const cur = typeof page.viewportSize === "function" ? page.viewportSize() : null;`,
    `    const vh = __XRAY_CFG__.viewportHeight || (cur && cur.height) || (__XRAY_CFG__.viewportWidth <= 480 ? 844 : 800);`,
    `    await __egoSetViewport(page, __XRAY_CFG__.viewportWidth, vh);`,
    `  }`,
    `}`,
    `const __xrayPayload = await page.evaluate((cfg) => {`,
    EGO_IS_SENSITIVE_HELPER_JS,
    `  const STYLE_ID = "__jeito_xray_freeze_style__";`,
    `  let frozenAnimations = false;`,
    `  try {`,
    `    let styleEl = document.getElementById(STYLE_ID);`,
    `    if (!styleEl) {`,
    `      styleEl = document.createElement("style");`,
    `      styleEl.id = STYLE_ID;`,
    `      styleEl.textContent = "*, *::before, *::after { animation-play-state: paused !important; transition: none !important; animation-duration: 0s !important; scroll-behavior: auto !important; }";`,
    `      (document.head || document.documentElement)?.appendChild(styleEl);`,
    `    }`,
    `    frozenAnimations = true;`,
    `  } catch {}`,
    ``,
    `  const parseStackSource = (stackVal) => {`,
    `    const txt = typeof stackVal === "string" ? stackVal : (stackVal && typeof stackVal.stack === "string" ? stackVal.stack : "");`,
    `    if (!txt) return null;`,
    `    for (const rawLine of txt.split(/\\r?\\n/)) {`,
    `      if (/node_modules|react-dom|scheduler|jsx-(?:dev-)?runtime|\\.vite\\/deps/i.test(rawLine)) continue;`,
    `      let line = rawLine.trim();`,
    `      const v8Paren = line.match(/^at\\s+.+?\\s+\\((.+)\\)$/);`,
    `      if (v8Paren) {`,
    `        line = v8Paren[1];`,
    `      } else {`,
    `        line = line.replace(/^at\\s+/, "");`,
    `        const ffAt = line.match(/^[^/\\s@]+@(.+)$/);`,
    `        if (ffAt) line = ffAt[1];`,
    `      }`,
    `      line = line.replace(/^https?:\\/\\/[^/]+\\//i, "").replace(/^file:\\/\\//i, "").replace(/[?#][^\\s:)]*/g, "");`,
    `      const m = line.match(/([A-Za-z0-9_./\\\\()[\\]@+$-]+\\.(?:[cm]?[jt]sx?|svelte|vue)):(\\d+)(?::\\d+)?/);`,
    `      if (m) return { fileName: m[1], lineNumber: Number(m[2]) };`,
    `    }`,
    `    return null;`,
    `  };`,
    ``,
    `  const resolveFrameworkSource = (startEl) => {`,
    `    let cur = startEl;`,
    `    for (let up = 0; cur && up < 8; up++, cur = cur.parentElement) {`,
    `      const keys = Object.keys(cur);`,
    `      const fiberKey = keys.find((k) => k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$"));`,
    `      if (fiberKey && cur[fiberKey]) {`,
    `        let fiber = cur[fiberKey];`,
    `        const visited = new Set();`,
    `        for (let hops = 0; fiber && hops < 16 && !visited.has(fiber); hops++) {`,
    `          visited.add(fiber);`,
    `          const dbg = fiber._debugSource || (fiber._debugOwner && fiber._debugOwner._debugSource);`,
    `          const compName = (fiber._debugOwner && fiber._debugOwner.type && (fiber._debugOwner.type.displayName || fiber._debugOwner.type.name))`,
    `            || (fiber.type && typeof fiber.type === "function" && (fiber.type.displayName || fiber.type.name))`,
    `            || undefined;`,
    `          if (dbg && typeof dbg.fileName === "string" && dbg.fileName) {`,
    `            const linePart = typeof dbg.lineNumber === "number" ? ":" + dbg.lineNumber : "";`,
    `            return { source: dbg.fileName + linePart, component: compName, framework: "react" };`,
    `          }`,
    `          const fromStack = parseStackSource(fiber._debugStack || (fiber._debugOwner && fiber._debugOwner._debugStack));`,
    `          if (fromStack) {`,
    `            return { source: fromStack.fileName + ":" + fromStack.lineNumber, component: compName, framework: "react" };`,
    `          }`,
    `          fiber = fiber._debugOwner || fiber.return || null;`,
    `        }`,
    `      }`,
    `      if (cur.__vueParentComponent) {`,
    `        let comp = cur.__vueParentComponent;`,
    `        for (let hops = 0; comp && hops < 8; hops++, comp = comp.parent) {`,
    `          const file = comp.type && comp.type.__file;`,
    `          if (typeof file === "string" && file) {`,
    `            const line = (comp.type && typeof comp.type.__line === "number" ? comp.type.__line : undefined)`,
    `              ?? (comp.vnode && comp.vnode.loc && comp.vnode.loc.start && typeof comp.vnode.loc.start.line === "number" ? comp.vnode.loc.start.line : undefined);`,
    `            return {`,
    `              source: line !== undefined ? file + ":" + line : file,`,
    `              component: (comp.type && (comp.type.name || comp.type.__name)) || undefined,`,
    `              framework: "vue",`,
    `            };`,
    `          }`,
    `        }`,
    `      }`,
    `      if (cur.__svelte_meta && cur.__svelte_meta.loc && typeof cur.__svelte_meta.loc.file === "string") {`,
    `        const loc = cur.__svelte_meta.loc;`,
    `        const linePart = typeof loc.line === "number" ? ":" + loc.line : "";`,
    `        return { source: loc.file + linePart, framework: "svelte" };`,
    `      }`,
    `    }`,
    `    return null;`,
    `  };`,
    ``,
    `  const root = cfg.selector ? document.querySelector(cfg.selector) : document;`,
    `  const innerW = Number(window.innerWidth || document.documentElement?.clientWidth || cfg.viewportWidth || 0);`,
    `  const docScrollW = Number(document.documentElement?.scrollWidth || 0);`,
    `  const documentOverflowX = innerW > 0 && docScrollW > innerW;`,
    `  const elements = [];`,
    `  const elEntries = [];`,
    `  const overflowRefs = [];`,
    ``,
    `  if (root && typeof root.querySelectorAll === "function") {`,
    `    const candidates = Array.from(root.querySelectorAll(cfg.interactiveSelector));`,
    `    const seen = new Set();`,
    `    for (const el of candidates) {`,
    `      if (elements.length >= cfg.maxElements) break;`,
    `      if (!el || seen.has(el)) continue;`,
    `      seen.add(el);`,
    `      const style = typeof window.getComputedStyle === "function" ? window.getComputedStyle(el) : null;`,
    `      if (style && (style.display === "none" || style.visibility === "hidden")) continue;`,
    `      const rawRect = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : { x: 0, y: 0, width: 0, height: 0, right: 0, bottom: 0 };`,
    `      const width = Number(rawRect.width || 0);`,
    `      const height = Number(rawRect.height || 0);`,
    `      if (width <= 0 && height <= 0) continue;`,
    `      const x = Math.round(Number(rawRect.x ?? rawRect.left ?? 0) * 10) / 10;`,
    `      const y = Math.round(Number(rawRect.y ?? rawRect.top ?? 0) * 10) / 10;`,
    `      const right = Math.round(Number(rawRect.right ?? (x + width)) * 10) / 10;`,
    `      const bottom = Math.round(Number(rawRect.bottom ?? (y + height)) * 10) / 10;`,
    `      const ref = "@e" + (elements.length + 1);`,
    `      const flags = [];`,
    `      if (innerW > 0 && right > innerW) {`,
    `        flags.push("OVERFLOW_X");`,
    `        overflowRefs.push(ref);`,
    `      }`,
      `      const tag = String(el.tagName || "div").toLowerCase();`,
      `      const role = (typeof el.getAttribute === "function" ? el.getAttribute("role") : null) || undefined;`,
      `      const inputType = tag === "input" ? String(el.getAttribute?.("type") || el.type || "text").toLowerCase() : undefined;`,
      `      const sensitive = isSensitiveEl(el, inputType);`,
      `      const ariaLabel = String(el.getAttribute?.("aria-label") || "").replace(/\\s+/g, " ").trim();`,
      `      const placeholder = String(el.getAttribute?.("placeholder") || "").replace(/\\s+/g, " ").trim();`,
      `      const nameAttr = String(el.getAttribute?.("name") || "").trim();`,
      `      const rawText = sensitive`,
      `        ? (ariaLabel || placeholder || nameAttr || "[REDACTED]").slice(0, 80)`,
      `        : String(ariaLabel || el.innerText || el.textContent || el.value || placeholder || "").replace(/\\s+/g, " ").trim().slice(0, 80);`,
      `      let value;`,
      `      if (tag === "input" || tag === "textarea" || tag === "select") {`,
      `        if (sensitive) value = "[REDACTED]";`,
      `        else if (el.value !== undefined && el.value !== null && String(el.value).length > 0) value = String(el.value).slice(0, 80);`,
      `      }`,
      `      const fw = resolveFrameworkSource(el);`,
      `      const elEntry = {`,
      `        ref,`,
      `        tag,`,
      `        ...(role ? { role } : {}),`,
      `        ...(inputType ? { type: inputType } : {}),`,
      `        ...(rawText ? { text: rawText } : {}),`,
      `        ...(value !== undefined ? { value } : {}),`,
      `        ...(sensitive ? { sensitive: true } : {}),`,
      `        ...(fw && fw.source ? { source: fw.source } : {}),`,
      `        ...(fw && fw.component ? { component: fw.component } : {}),`,
      `        ...(fw && fw.framework ? { framework: fw.framework } : {}),`,
      `        rect: { x, y, width: Math.round(width * 10) / 10, height: Math.round(height * 10) / 10, right, bottom },`,
      `        flags,`,
      `      };`,
      `      elements.push(elEntry);`,
      `      elEntries.push({ ...elEntry, _el: el });`,
      `    }`,
      `  }`,
      ``,
      `  const snapshotLines = elements.map((el) => {`,
      `    const parts = [el.ref, "<" + el.tag + (el.role ? " role=" + el.role : "") + ">"];`,
      `    if (el.text) parts.push(JSON.stringify(el.text));`,
      `    if (el.value !== undefined) parts.push("value=" + JSON.stringify(el.value));`,
      `    if (el.source) parts.push("[" + el.source + (el.component ? " " + el.component : "") + "]");`,
      `    parts.push("(" + el.rect.x + "," + el.rect.y + " " + el.rect.width + "x" + el.rect.height + ")");`,
      `    if (el.flags.length) parts.push(el.flags.join(","));`,
      `    return parts.join(" ");`,
      `  });`,
    EGO_LAYOUT_COLLISIONS_HELPER_JS,
    `  const layoutCollisions = collectLayoutCollisions(root, elEntries, resolveFrameworkSource);`,
    `  return {`,
    `    frozenAnimations,`,
    `    viewportWidth: innerW,`,
    `    documentOverflowX,`,
    `    overflowRefs,`,
    `    overflowCount: overflowRefs.length,`,
    `    layoutCollisions,`,
    `    collisionCount: layoutCollisions.length,`,
    `    elements,`,
    `    snapshot: snapshotLines.join("\\n"),`,
    `    url: typeof window.location?.href === "string" ? window.location.href : undefined,`,
    `    title: typeof document.title === "string" ? document.title : undefined,`,
    `  };`,
    `}, __XRAY_CFG__);`,
    `return __xrayPayload;`,
  ].join("\n");
}

export async function runEgoXray(
  opts: EgoXrayOptions,
  sharedStore: CodemodeSharedStore,
  signal?: AbortSignal,
): Promise<EgoXrayResult> {
  const jsBody = buildEgoXrayScript({
    url: opts.url,
    selector: opts.selector,
    viewportWidth: opts.viewportWidth,
    viewportHeight: opts.viewportHeight,
    maxElements: opts.maxElements,
  });
  const base = await runEgoBrowser(jsBody, opts, sharedStore, signal);
  const rawVal = base.value && typeof base.value === "object" && !Array.isArray(base.value)
    ? (base.value as Record<string, unknown>)
    : {};
  const elements = redactSecretsValue(Array.isArray(rawVal.elements) ? (rawVal.elements as EgoXrayElement[]) : []);
  const overflowRefs = Array.isArray(rawVal.overflowRefs)
    ? (rawVal.overflowRefs as unknown[]).map((r) => String(r))
    : elements.filter((e) => Array.isArray(e.flags) && e.flags.includes("OVERFLOW_X")).map((e) => e.ref);
  const snapshot = redactSecretsText(typeof rawVal.snapshot === "string" ? rawVal.snapshot : "");
  const viewportWidth = typeof rawVal.viewportWidth === "number" ? rawVal.viewportWidth : (opts.viewportWidth ?? 0);
  const documentOverflowX = Boolean(rawVal.documentOverflowX);
  const frozenAnimations = Boolean(rawVal.frozenAnimations);
  const layoutCollisions = redactSecretsValue(
    Array.isArray(rawVal.layoutCollisions) ? (rawVal.layoutCollisions as EgoLayoutCollision[]) : [],
  );
  const url = typeof rawVal.url === "string" ? redactSecretsText(rawVal.url) : undefined;
  const title = typeof rawVal.title === "string" ? redactSecretsText(rawVal.title) : undefined;

  return {
    ...base,
    output: redactSecretsText(base.output),
    ...(base.stderr ? { stderr: redactSecretsText(base.stderr) } : {}),
    ...(base.error ? { error: redactSecretsText(base.error) } : {}),
    ...(base.value !== undefined ? { value: redactSecretsValue(base.value) } : {}),
    elements,
    overflowRefs,
    overflowCount: overflowRefs.length,
    documentOverflowX,
    viewportWidth,
    frozenAnimations,
    layoutCollisions,
    collisionCount: layoutCollisions.length,
    snapshot,
    ...(url ? { url } : {}),
    ...(title ? { title } : {}),
  };
}

// Shared in-page React/Vue/Svelte fiber source resolver snippet reused across xray, captureStrip, visualDiff, and snapshot
const EGO_FRAMEWORK_SOURCE_HELPERS_JS = [
  `  const parseStackSource = (stackVal) => {`,
  `    const txt = typeof stackVal === "string" ? stackVal : (stackVal && typeof stackVal.stack === "string" ? stackVal.stack : "");`,
  `    if (!txt) return null;`,
  `    for (const rawLine of txt.split(/\\r?\\n/)) {`,
  `      if (/node_modules|react-dom|scheduler|jsx-(?:dev-)?runtime|\\.vite\\/deps/i.test(rawLine)) continue;`,
  `      let line = rawLine.trim();`,
  `      const v8Paren = line.match(/^at\\s+.+?\\s+\\((.+)\\)$/);`,
  `      if (v8Paren) { line = v8Paren[1]; } else {`,
  `        line = line.replace(/^at\\s+/, "");`,
  `        const ffAt = line.match(/^[^/\\s@]+@(.+)$/);`,
  `        if (ffAt) line = ffAt[1];`,
  `      }`,
  `      line = line.replace(/^https?:\\/\\/[^/]+\\//i, "").replace(/^file:\\/\\//i, "").replace(/[?#][^\\s:)]*/g, "");`,
  `      const m = line.match(/([A-Za-z0-9_./\\\\()[\\]@+$-]+\\.(?:[cm]?[jt]sx?|svelte|vue)):(\\d+)(?::\\d+)?/);`,
  `      if (m) return { fileName: m[1], lineNumber: Number(m[2]) };`,
  `    }`,
  `    return null;`,
  `  };`,
  `  const resolveFrameworkSource = (startEl) => {`,
  `    let cur = startEl;`,
  `    for (let up = 0; cur && up < 8; up++, cur = cur.parentElement) {`,
  `      const keys = Object.keys(cur);`,
  `      const fiberKey = keys.find((k) => k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$"));`,
  `      if (fiberKey && cur[fiberKey]) {`,
  `        let fiber = cur[fiberKey];`,
  `        const visited = new Set();`,
  `        for (let hops = 0; fiber && hops < 16 && !visited.has(fiber); hops++) {`,
  `          visited.add(fiber);`,
  `          const dbg = fiber._debugSource || (fiber._debugOwner && fiber._debugOwner._debugSource);`,
  `          const compName = (fiber._debugOwner && fiber._debugOwner.type && (fiber._debugOwner.type.displayName || fiber._debugOwner.type.name))`,
  `            || (fiber.type && typeof fiber.type === "function" && (fiber.type.displayName || fiber.type.name)) || undefined;`,
  `          if (dbg && typeof dbg.fileName === "string" && dbg.fileName) {`,
  `            const linePart = typeof dbg.lineNumber === "number" ? ":" + dbg.lineNumber : "";`,
  `            return { source: dbg.fileName + linePart, component: compName, framework: "react" };`,
  `          }`,
  `          const fromStack = parseStackSource(fiber._debugStack || (fiber._debugOwner && fiber._debugOwner._debugStack));`,
  `          if (fromStack) return { source: fromStack.fileName + ":" + fromStack.lineNumber, component: compName, framework: "react" };`,
  `          fiber = fiber._debugOwner || fiber.return || null;`,
  `        }`,
  `      }`,
  `      if (cur.__vueParentComponent) {`,
  `        let comp = cur.__vueParentComponent;`,
  `        for (let hops = 0; comp && hops < 8; hops++, comp = comp.parent) {`,
  `          const file = comp.type && comp.type.__file;`,
  `          if (typeof file === "string" && file) {`,
  `            const line = (comp.type && typeof comp.type.__line === "number" ? comp.type.__line : undefined)`,
  `              ?? (comp.vnode && comp.vnode.loc && comp.vnode.loc.start && typeof comp.vnode.loc.start.line === "number" ? comp.vnode.loc.start.line : undefined);`,
  `            return { source: line !== undefined ? file + ":" + line : file, component: (comp.type && (comp.type.name || comp.type.__name)) || undefined, framework: "vue" };`,
  `          }`,
  `        }`,
  `      }`,
  `      if (cur.__svelte_meta && cur.__svelte_meta.loc && typeof cur.__svelte_meta.loc.file === "string") {`,
  `        const loc = cur.__svelte_meta.loc;`,
  `        return { source: typeof loc.line === "number" ? loc.file + ":" + loc.line : loc.file, framework: "svelte" };`,
  `      }`,
  `    }`,
  `    return null;`,
  `  };`,
].join("\n");

const EGO_ACTION_RUNNER_JS = [
  `async function __egoRunAction(page, action, savedRefs) {`,
  `  if (!action) return { triggered: false };`,
  `  const clickByRefOrSel = async (target) => {`,
  `    const trimmed = String(target ?? "").trim();`,
  `    const refM = /^@?(e\\d+)$/i.exec(trimmed);`,
  `    if (refM) {`,
  `      const attrId = refM[1].toLowerCase();`,
  `      const canonical = "@" + attrId;`,
  `      const fallbackMeta = savedRefs && savedRefs[canonical] ? savedRefs[canonical] : null;`,
  `      const sel = '[data-jeito-ref="' + attrId + '"]';`,
  `      const located = await page.evaluate(({ attrId, fallbackMeta }) => {`,
  `        let el = document.querySelector('[data-jeito-ref="' + attrId + '"]');`,
  `        if (!el && fallbackMeta) {`,
  `          const all = Array.from(document.querySelectorAll("*"));`,
  `          const norm = (s) => String(s || "").replace(/\\s+/g, " ").trim().toLowerCase();`,
  `          const wantLabel = norm(fallbackMeta.label || fallbackMeta.text || fallbackMeta.placeholder || fallbackMeta.name);`,
  `          el = all.find((c) => {`,
  `            if (fallbackMeta.tag && String(c.tagName || "").toLowerCase() !== fallbackMeta.tag) return false;`,
  `            if (fallbackMeta.role && (c.getAttribute?.("role") || "") !== fallbackMeta.role) return false;`,
  `            if (!wantLabel) return true;`,
  `            const got = norm(c.getAttribute?.("aria-label") || c.innerText || c.textContent || c.getAttribute?.("placeholder") || c.getAttribute?.("name"));`,
  `            return got === wantLabel || got.includes(wantLabel);`,
  `          }) || null;`,
  `          if (el && typeof el.setAttribute === "function") el.setAttribute("data-jeito-ref", attrId);`,
  `        }`,
  `        if (!el) return { found: false };`,
  `        if (typeof el.scrollIntoView === "function") try { el.scrollIntoView({ block: "center", inline: "center" }); } catch {}`,
  `        return { found: true };`,
  `      }, { attrId, fallbackMeta });`,
  `      if (!located?.found) throw new Error("Action target " + canonical + " not found");`,
  `      if (typeof page.click === "function") { try { await page.click(sel); return { triggered: true, kind: "ref-click", target: canonical }; } catch {} }`,
  `      await page.evaluate((s) => { const el = document.querySelector(s); if (el && typeof el.click === "function") el.click(); }, sel);`,
  `      return { triggered: true, kind: "ref-click", target: canonical };`,
  `    }`,
  `    if (typeof page.click === "function") { try { await page.click(trimmed); return { triggered: true, kind: "selector-click", target: trimmed }; } catch {} }`,
  `    const clicked = await page.evaluate((s) => { const el = document.querySelector(s); if (!el) return false; if (typeof el.click === "function") el.click(); return true; }, trimmed);`,
  `    if (!clicked) throw new Error("Action selector not found: " + trimmed);`,
  `    return { triggered: true, kind: "selector-click", target: trimmed };`,
  `  };`,
  `  if (typeof action === "string") {`,
  `    const trimmed = action.trim();`,
  `    if (!trimmed) return { triggered: false };`,
  `    if (/^@e\\d+$/i.test(trimmed)) return await clickByRefOrSel(trimmed);`,
  `    const isJsSnippet = /^js:/i.test(trimmed) || /(?:=>|;|\\n|\\bawait\\b|\\bpage\\.|\\bdocument\\.|\\bwindow\\.)/.test(trimmed);`,
  `    if (isJsSnippet) {`,
  `      const src = trimmed.replace(/^js:/i, "").trim();`,
  `      const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;`,
  `      await new AsyncFn("page", src)(page);`,
  `      return { triggered: true, kind: "js" };`,
  `    }`,
  `    return await clickByRefOrSel(trimmed);`,
  `  }`,
  `  if (action && typeof action === "object") {`,
  `    if (typeof action.js === "string" && action.js.trim()) {`,
  `      const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;`,
  `      await new AsyncFn("page", action.js)(page);`,
  `      return { triggered: true, kind: "js" };`,
  `    }`,
  `    if (typeof action.click === "string" && action.click.trim()) return await clickByRefOrSel(action.click);`,
  `    if (typeof action.ref === "string" && action.ref.trim()) return await clickByRefOrSel(action.ref);`,
  `    if (typeof action.selector === "string" && action.selector.trim()) return await clickByRefOrSel(action.selector);`,
  `    if (action.fill && typeof action.fill === "object") {`,
  `      const target = String(action.fill.ref || action.fill.selector || "").trim();`,
  `      const sel = /^@?(e\\d+)$/i.test(target) ? '[data-jeito-ref="' + target.replace(/^@/, "").toLowerCase() + '"]' : target;`,
  `      const val = String(action.fill.value ?? "");`,
  `      if (typeof page.fill === "function") { try { await page.fill(sel, val); return { triggered: true, kind: "fill" }; } catch {} }`,
  `      await page.evaluate(({ sel, val }) => { const el = document.querySelector(sel); if (el) { el.value = val; el.dispatchEvent?.(new Event("input", { bubbles: true })); el.dispatchEvent?.(new Event("change", { bubbles: true })); } }, { sel, val });`,
  `      return { triggered: true, kind: "fill" };`,
  `    }`,
  `    if (typeof action.hover === "string" && action.hover.trim()) {`,
  `      const target = action.hover.trim();`,
  `      const sel = /^@?(e\\d+)$/i.test(target) ? '[data-jeito-ref="' + target.replace(/^@/, "").toLowerCase() + '"]' : target;`,
  `      if (typeof page.hover === "function") { try { await page.hover(sel); return { triggered: true, kind: "hover" }; } catch {} }`,
  `      await page.evaluate((s) => { const el = document.querySelector(s); if (el) { el.dispatchEvent?.(new Event("mouseover", { bubbles: true })); el.dispatchEvent?.(new Event("mouseenter", { bubbles: false })); } }, sel);`,
  `      return { triggered: true, kind: "hover" };`,
  `    }`,
  `  }`,
  `  return { triggered: false };`,
  `}`,
].join("\n");

function makeTempPngPath(prefix: string): string {
  return join(tmpdir(), `jeito-ego-${prefix}-${randomUUID().slice(0, 12)}.png`);
}

function resolveOutputPngPath(
  requestedPath: string | undefined,
  prefix: string,
  cwd?: string,
): { ok: true; path: string } | { ok: false; error: string } {
  if (typeof requestedPath === "string" && requestedPath.trim()) {
    const check = validateScreenshotPath(requestedPath, cwd);
    if (!check.ok) return check;
    if (extname(check.path).toLowerCase() !== ".png") {
      return { ok: false, error: `Refused output path '${requestedPath}': expected .png extension` };
    }
    return check;
  }
  return { ok: true, path: makeTempPngPath(prefix) };
}

function safeUnlinkTempFiles(paths: string[], keepPath?: string): void {
  const keepCanon = keepPath ? resolveCanonicalPath(keepPath) : undefined;
  const tmpRoots = [tmpdir(), "/tmp", "/private/tmp"].map(resolveCanonicalPath);
  for (const p of paths) {
    if (!p) continue;
    try {
      const canon = resolveCanonicalPath(p);
      if (keepCanon && canon === keepCanon) continue;
      if (!tmpRoots.some((r) => canon.startsWith(r + sep))) continue;
      if (existsSync(canon)) rmSync(canon, { force: true });
    } catch {}
  }
}

// ============================================================================
// 1. Multi-Frame Motion / Video Keyframe Contact-Sheet Strip (ego.captureStrip)
// ============================================================================

export type EgoActionInput =
  | string
  | {
      js?: string;
      click?: string;
      selector?: string;
      ref?: string;
      fill?: { ref?: string; selector?: string; value: string };
      hover?: string;
    };

export interface EgoViewportSpec {
  width: number;
  height?: number;
  mobile?: boolean;
}

function extractViewportOpts(opts: {
  viewport?: EgoViewportSpec;
  viewportWidth?: number;
  viewportHeight?: number;
}): { viewportWidth?: number; viewportHeight?: number; viewportMobile?: boolean } {
  const vp = opts.viewport && typeof opts.viewport === "object" ? opts.viewport : undefined;
  const rawW = vp?.width ?? opts.viewportWidth;
  const rawH = vp?.height ?? opts.viewportHeight;
  const viewportWidth = typeof rawW === "number" && Number.isFinite(rawW) && rawW > 0 ? Math.floor(rawW) : undefined;
  const viewportHeight = typeof rawH === "number" && Number.isFinite(rawH) && rawH > 0 ? Math.floor(rawH) : undefined;
  const viewportMobile = typeof vp?.mobile === "boolean" ? vp.mobile : undefined;
  return { viewportWidth, viewportHeight, viewportMobile };
}

export interface EgoCaptureStripOptions extends EgoRunOptions {
  url?: string;
  action?: EgoActionInput;
  triggerSelector?: string;
  framesMs?: number[];
  selector?: string;
  viewport?: EgoViewportSpec;
  viewportWidth?: number;
  viewportHeight?: number;
  scrub?: boolean;
  maxTileWidth?: number;
  stripPath?: string;
}

export interface EgoStripChangedRect {
  id: string;
  tag: string;
  text?: string;
  source?: string;
  from: Rect;
  to: Rect;
  dx: number;
  dy: number;
  dw: number;
  dh: number;
  velocityPxPerSec: number;
  offscreenClipped: boolean;
  opacity: number;
  transform: string;
}

export interface EgoStripActiveAnimation {
  name: string;
  playState: string;
  currentTime: number | null;
  duration: number | null;
  targetTag?: string;
  source?: string;
}

export interface EgoStripFrameTelemetry {
  ms: number;
  changedRects: EgoStripChangedRect[];
  clsDelta: number;
  offscreenClippedCount: number;
  activeAnimations: EgoStripActiveAnimation[];
}

export interface EgoCaptureStripResult extends EgoRunResult {
  frameCount: number;
  timingMode: "waapi-scrub" | "realtime";
  frames: EgoStripFrameTelemetry[];
  totalCls: number;
  stripPath?: string;
  stripWidth?: number;
  stripHeight?: number;
}

export function normalizeFramesMs(raw?: number[]): number[] {
  const defaults = [0, 80, 180, 400];
  if (!Array.isArray(raw) || raw.length === 0) return defaults;
  const cleaned = [...new Set(
    raw
      .map((n) => Number(n))
      .filter((n) => Number.isFinite(n) && n >= 0)
      .map((n) => Math.min(30_000, Math.round(n))),
  )].sort((a, b) => a - b);
  if (cleaned.length === 0) return defaults;
  return cleaned.slice(0, 8);
}

export function buildEgoCaptureStripScript(options: {
  url?: string;
  action?: EgoActionInput;
  framesMs: number[];
  framePaths: string[];
  selector?: string;
  viewportWidth?: number;
  viewportHeight?: number;
  viewportMobile?: boolean;
  scrub?: boolean;
  savedRefs?: Record<string, EgoSavedRef>;
}): string {
  const cfg = JSON.stringify({
    url: typeof options.url === "string" && options.url.trim() ? options.url.trim() : null,
    action: options.action ?? null,
    framesMs: options.framesMs,
    framePaths: options.framePaths,
    selector: typeof options.selector === "string" && options.selector.trim() ? options.selector.trim() : null,
    viewportWidth: typeof options.viewportWidth === "number" && Number.isFinite(options.viewportWidth) && options.viewportWidth > 0
      ? Math.floor(options.viewportWidth) : null,
    viewportHeight: typeof options.viewportHeight === "number" && Number.isFinite(options.viewportHeight) && options.viewportHeight > 0
      ? Math.floor(options.viewportHeight) : null,
    viewportMobile: typeof options.viewportMobile === "boolean" ? options.viewportMobile : null,
    scrub: options.scrub !== false,
    savedRefs: options.savedRefs ?? {},
  });

  return [
    `const __STRIP_CFG__ = ${cfg};`,
    `if (!page || typeof page.evaluate !== "function") {`,
    `  throw new Error("ego.captureStrip() requires an active browser page");`,
    `}`,
    EGO_ACTION_RUNNER_JS,
    EGO_VIEWPORT_MEDIA_HELPERS_JS,
    `if (__STRIP_CFG__.viewportWidth || __STRIP_CFG__.viewportHeight) {`,
    `  const cur = typeof page.viewportSize === "function" ? page.viewportSize() : null;`,
    `  const vw = __STRIP_CFG__.viewportWidth || (cur && cur.width) || 1280;`,
    `  const vh = __STRIP_CFG__.viewportHeight || (cur && cur.height) || 800;`,
    `  await __egoSetViewport(page, vw, vh, __STRIP_CFG__.viewportMobile);`,
    `}`,
    `if (__STRIP_CFG__.url && typeof page.goto === "function") {`,
    `  try { await page.goto(__STRIP_CFG__.url, { waitUntil: "domcontentloaded" }); }`,
    `  catch { await page.goto(__STRIP_CFG__.url); }`,
    `  if (__STRIP_CFG__.viewportWidth || __STRIP_CFG__.viewportHeight) {`,
    `    const cur = typeof page.viewportSize === "function" ? page.viewportSize() : null;`,
    `    const vw = __STRIP_CFG__.viewportWidth || (cur && cur.width) || 1280;`,
    `    const vh = __STRIP_CFG__.viewportHeight || (cur && cur.height) || 800;`,
    `    await __egoSetViewport(page, vw, vh, __STRIP_CFG__.viewportMobile);`,
    `  }`,
    `}`,
    `const __sampleDom = async (selector, prevNodes, deltaMs) => {`,
    `  return await page.evaluate(({ selector, prevNodes, deltaMs }) => {`,
    EGO_FRAMEWORK_SOURCE_HELPERS_JS,
    EGO_IS_SENSITIVE_HELPER_JS,
    `    const root = selector ? document.querySelector(selector) : document;`,
    `    const vw = Number(window.innerWidth || document.documentElement?.clientWidth || 1280);`,
    `    const vh = Number(window.innerHeight || document.documentElement?.clientHeight || 800);`,
    `    if (!window.__jeitoClsInstalled && typeof PerformanceObserver === "function") {`,
    `      window.__jeitoClsInstalled = true;`,
    `      window.__jeitoClsQueue = [];`,
    `      try {`,
    `        const obs = new PerformanceObserver((list) => {`,
    `          for (const e of list.getEntries()) {`,
    `            if (e && !e.hadRecentInput && typeof e.value === "number") window.__jeitoClsQueue.push(e.value);`,
    `          }`,
    `        });`,
    `        obs.observe({ type: "layout-shift", buffered: false });`,
    `      } catch {}`,
    `    }`,
    `    let obsCls = 0;`,
    `    if (Array.isArray(window.__jeitoClsQueue) && window.__jeitoClsQueue.length > 0) {`,
    `      while (window.__jeitoClsQueue.length) obsCls += Number(window.__jeitoClsQueue.shift() || 0);`,
    `    }`,
    `    const rawAnims = typeof document.getAnimations === "function" ? document.getAnimations() : [];`,
    `    const animatedTargets = [];`,
    `    for (const a of rawAnims) {`,
    `      const targetEl = a && a.effect && a.effect.target ? a.effect.target : null;`,
    `      if (!targetEl || targetEl.nodeType !== 1) continue;`,
    `      if (selector && root && root !== document && typeof root.contains === "function" && !root.contains(targetEl)) continue;`,
    `      animatedTargets.push(targetEl);`,
    `    }`,
    `    const query = selector ? "*" : 'button, a, input, select, textarea, [contenteditable], [role], [data-jeito-ref], section, nav, aside, dialog, main, header, footer, [class*="modal"], [class*="drawer"], [class*="card"], [class*="panel"], [style*="transform"], [style*="opacity"], [style*="transition"], [style*="animation"]';`,
    `    const queriedEls = root && typeof root.querySelectorAll === "function" ? Array.from(root.querySelectorAll(query)) : [];`,
    `    const rawEls = [...animatedTargets, ...queriedEls];`,
    `    if (selector && root && root !== document && !rawEls.includes(root)) rawEls.unshift(root);`,
    `    const nodes = {};`,
    `    const changedRects = [];`,
    `    let estCls = 0;`,
    `    let offscreenClippedCount = 0;`,
    `    const seen = new Set();`,
    `    const cssStyleAnims = [];`,
    `    let idx = 0;`,
    `    for (const el of rawEls) {`,
    `      if (idx >= 60) break;`,
    `      if (!el || seen.has(el)) continue;`,
    `      seen.add(el);`,
    `      const st = typeof window.getComputedStyle === "function" ? window.getComputedStyle(el) : null;`,
    `      if (st && (st.display === "none" || st.visibility === "hidden")) continue;`,
    `      const r = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : { x: 0, y: 0, width: 0, height: 0, right: 0, bottom: 0 };`,
    `      const rect = {`,
    `        x: Math.round(Number(r.x ?? r.left ?? 0) * 10) / 10,`,
    `        y: Math.round(Number(r.y ?? r.top ?? 0) * 10) / 10,`,
    `        width: Math.round(Number(r.width || 0) * 10) / 10,`,
    `        height: Math.round(Number(r.height || 0) * 10) / 10,`,
    `      };`,
    `      if (rect.width <= 0 && rect.height <= 0) continue;`,
    `      const tag = String(el.tagName || "div").toLowerCase();`,
    `      const idAttr = el.getAttribute?.("data-jeito-ref") || el.id || el.getAttribute?.("data-testid") || (tag + "#" + idx);`,
    `      const key = String(idAttr);`,
    `      idx++;`,
    `      const opacity = st && st.opacity !== undefined && st.opacity !== "" ? Number(st.opacity) : 1;`,
    `      const transform = (st && typeof st.transform === "string" && st.transform) ? st.transform : "none";`,
    `      if (st && typeof document.getAnimations !== "function") {`,
    `        const animName = typeof st.animationName === "string" ? st.animationName.trim() : "";`,
    `        const animDur = typeof st.animationDuration === "string" ? parseFloat(st.animationDuration) : 0;`,
    `        if (animName && animName !== "none" && animDur > 0) {`,
    `          cssStyleAnims.push({ name: animName, playState: String(st.animationPlayState || "running"), currentTime: null, duration: Math.round(animDur * 1000), targetTag: tag, targetEl: el });`,
    `        }`,
    `      }`,
    `      const clipped = (rect.x < 0 || rect.x + rect.width > vw || rect.y + rect.height > vh);`,
    `      if (clipped) offscreenClippedCount++;`,
    `      const fw = resolveFrameworkSource(el);`,
    `      const inputType = tag === "input" ? String(el.getAttribute?.("type") || el.type || "text").toLowerCase() : undefined;`,
    `      const sensitive = isSensitiveEl(el, inputType);`,
    `      const ariaLabel = String(el.getAttribute?.("aria-label") || "").replace(/\\s+/g, " ").trim();`,
    `      const nameAttr = String(el.getAttribute?.("name") || "").trim();`,
    `      const placeholder = String(el.getAttribute?.("placeholder") || "").replace(/\\s+/g, " ").trim();`,
    `      const text = sensitive`,
    `        ? (ariaLabel || nameAttr || placeholder || "[REDACTED]").slice(0, 60)`,
    `        : String(ariaLabel || el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 60);`,
    `      nodes[key] = { rect, opacity, transform, tag, source: fw?.source, text, clipped, ...(sensitive ? { sensitive: true } : {}) };`,
    `      const prev = prevNodes && prevNodes[key];`,
    `      if (prev) {`,
    `        const dx = Math.round((rect.x - prev.rect.x) * 10) / 10;`,
    `        const dy = Math.round((rect.y - prev.rect.y) * 10) / 10;`,
    `        const dw = Math.round((rect.width - prev.rect.width) * 10) / 10;`,
    `        const dh = Math.round((rect.height - prev.rect.height) * 10) / 10;`,
    `        const moved = Math.abs(dx) >= 0.5 || Math.abs(dy) >= 0.5 || Math.abs(dw) >= 0.5 || Math.abs(dh) >= 0.5;`,
    `        const styledChanged = Math.abs(opacity - prev.opacity) >= 0.01 || transform !== prev.transform;`,
    `        if (moved || styledChanged) {`,
    `          const dist = Math.hypot(dx, dy);`,
    `          const vel = deltaMs > 0 ? Math.round((dist / (deltaMs / 1000)) * 10) / 10 : 0;`,
    `          changedRects.push({`,
    `            id: key, tag, ...(text ? { text } : {}), ...(fw?.source ? { source: fw.source } : {}),`,
    `            from: prev.rect, to: rect, dx, dy, dw, dh, velocityPxPerSec: vel,`,
    `            offscreenClipped: clipped, opacity, transform,`,
    `          });`,
    `          // Estimate CLS when layout rect shifted without a CSS transform animation`,
    `          if (moved && transform === prev.transform && vw > 0 && vh > 0) {`,
    `            const impactArea = Math.min(vw * vh, Math.max(rect.width * rect.height, prev.rect.width * prev.rect.height));`,
    `            const impactFraction = impactArea / (vw * vh);`,
    `            const distanceFraction = Math.min(1, Math.max(Math.abs(dx), Math.abs(dy)) / Math.max(vw, vh));`,
    `            estCls += impactFraction * distanceFraction;`,
    `          }`,
    `        }`,
    `      }`,
    `    }`,
    `    const activeAnimations = [];`,
    `    const seenAnimKeys = new Set();`,
    `    for (const a of rawAnims) {`,
    `      if (!a) continue;`,
    `      const ps = String(a.playState || "running");`,
    `      if (ps === "idle" || ps === "finished") continue;`,
    `      const targetEl = a.effect && a.effect.target ? a.effect.target : null;`,
    `      const fw = targetEl ? resolveFrameworkSource(targetEl) : null;`,
    `      const timing = a.effect && typeof a.effect.getTiming === "function" ? a.effect.getTiming() : null;`,
    `      const name = String(a.animationName || a.transitionProperty || a.id || "animation");`,
    `      const targetTag = targetEl ? String(targetEl.tagName || "").toLowerCase() : undefined;`,
    `      const dedupKey = (targetTag || "") + "|" + name;`,
    `      seenAnimKeys.add(dedupKey);`,
    `      activeAnimations.push({`,
    `        name,`,
    `        playState: String(a.playState || "running"),`,
    `        currentTime: typeof a.currentTime === "number" && Number.isFinite(a.currentTime) ? Math.round(a.currentTime * 10) / 10 : null,`,
    `        duration: timing && typeof timing.duration === "number" && Number.isFinite(timing.duration) ? timing.duration : null,`,
    `        ...(targetTag ? { targetTag } : {}),`,
    `        ...(fw?.source ? { source: fw.source } : {}),`,
    `      });`,
    `    }`,
    `    for (const ca of cssStyleAnims) {`,
    `      const cleanName = ca.name.replace(/^transition:/, "");`,
    `      if (seenAnimKeys.has((ca.targetTag || "") + "|" + cleanName) || seenAnimKeys.has((ca.targetTag || "") + "|" + ca.name)) continue;`,
    `      seenAnimKeys.add((ca.targetTag || "") + "|" + ca.name);`,
    `      const fw = ca.targetEl ? resolveFrameworkSource(ca.targetEl) : null;`,
    `      activeAnimations.push({`,
    `        name: ca.name,`,
    `        playState: ca.playState,`,
    `        currentTime: ca.currentTime,`,
    `        duration: ca.duration,`,
    `        ...(ca.targetTag ? { targetTag: ca.targetTag } : {}),`,
    `        ...(fw?.source ? { source: fw.source } : {}),`,
    `      });`,
    `    }`,
    `    const clsDelta = Math.round((obsCls > 0 ? obsCls : estCls) * 10000) / 10000;`,
    `    return { nodes, changedRects, clsDelta, offscreenClippedCount, activeAnimations };`,
    `  }, { selector, prevNodes, deltaMs });`,
    `};`,
    ``,
    `const __captureShot = async (destPath) => {`,
    `  if (typeof page.screenshot !== "function") throw new Error("page.screenshot is unavailable");`,
    `  const res = await page.screenshot({ path: destPath });`,
    `  return (typeof res === "string" && res) ? res : destPath;`,
    `};`,
    ``,
    `const __frames = [];`,
    `let __prevNodes = null;`,
    `let __prevMs = 0;`,
    `let __timingMode = "realtime";`,
    `const __firstIsZero = __STRIP_CFG__.framesMs[0] === 0;`,
    ``,
    `// Capture t=0ms pre-action baseline frame if requested`,
    `const __baseSample = await __sampleDom(__STRIP_CFG__.selector, null, 0);`,
    `__prevNodes = __baseSample.nodes;`,
    `if (__firstIsZero) {`,
    `  const __p0 = await __captureShot(__STRIP_CFG__.framePaths[0]);`,
    `  __frames.push({`,
    `    ms: 0, framePath: __p0, changedRects: [], clsDelta: 0,`,
    `    offscreenClippedCount: __baseSample.offscreenClippedCount,`,
    `    activeAnimations: __baseSample.activeAnimations,`,
    `  });`,
    `}`,
    ``,
    `// Trigger action`,
    `if (__STRIP_CFG__.action) {`,
    `  await __egoRunAction(page, __STRIP_CFG__.action, __STRIP_CFG__.savedRefs);`,
    `}`,
    ``,
    `// Auto-detect scrubbable WebAnimations/CSS transitions vs RAF/motion loops`,
    `const __waapiInfo = __STRIP_CFG__.scrub ? await page.evaluate(() => {`,
    `  const anims = typeof document.getAnimations === "function" ? document.getAnimations() : [];`,
    `  const scrubbable = anims.filter((a) => a && a.playState !== "finished" && a.playState !== "idle" && typeof a.pause === "function" && typeof a.currentTime === "number");`,
    `  if (scrubbable.length === 0) return { mode: "realtime", count: 0 };`,
    `  window.__jeitoScrubAnims = scrubbable.map((a) => { const base = Number(a.currentTime || 0); try { a.pause(); } catch {} return { anim: a, base }; });`,
    `  return { mode: "waapi-scrub", count: scrubbable.length };`,
    `}) : { mode: "realtime", count: 0 };`,
    `__timingMode = __waapiInfo?.mode === "waapi-scrub" ? "waapi-scrub" : "realtime";`,
    ``,
    `const __startIdx = __firstIsZero ? 1 : 0;`,
    `for (let i = __startIdx; i < __STRIP_CFG__.framesMs.length; i++) {`,
    `  const targetMs = __STRIP_CFG__.framesMs[i];`,
    `  const deltaMs = Math.max(0, targetMs - __prevMs);`,
    `  if (__timingMode === "waapi-scrub") {`,
    `    await page.evaluate((ms) => {`,
    `      const list = Array.isArray(window.__jeitoScrubAnims) ? window.__jeitoScrubAnims : [];`,
    `      for (const item of list) { try { item.anim.currentTime = item.base + ms; } catch {} }`,
    `    }, targetMs);`,
    `  } else if (deltaMs > 0) {`,
    `    await new Promise((r) => setTimeout(r, deltaMs));`,
    `  }`,
    `  const sample = await __sampleDom(__STRIP_CFG__.selector, __prevNodes, deltaMs);`,
    `  const fp = await __captureShot(__STRIP_CFG__.framePaths[i]);`,
    `  __frames.push({`,
    `    ms: targetMs,`,
    `    framePath: fp,`,
    `    changedRects: sample.changedRects,`,
    `    clsDelta: sample.clsDelta,`,
    `    offscreenClippedCount: sample.offscreenClippedCount,`,
    `    activeAnimations: sample.activeAnimations,`,
    `  });`,
    `  __prevNodes = sample.nodes;`,
    `  __prevMs = targetMs;`,
    `}`,
    `if (__timingMode === "waapi-scrub") {`,
    `  await page.evaluate(() => {`,
    `    const list = Array.isArray(window.__jeitoScrubAnims) ? window.__jeitoScrubAnims : [];`,
    `    for (const item of list) { try { item.anim.play?.(); } catch {} }`,
    `    delete window.__jeitoScrubAnims;`,
    `  });`,
    `}`,
    `return { timingMode: __timingMode, frames: __frames };`,
  ].join("\n");
}

export async function runEgoCaptureStrip(
  opts: EgoCaptureStripOptions,
  sharedStore: CodemodeSharedStore,
  signal?: AbortSignal,
): Promise<EgoCaptureStripResult> {
  const outCheck = resolveOutputPngPath(opts.stripPath, "strip", opts.cwd);
  if (!outCheck.ok) {
    return {
      ok: false,
      spaceId: getEgoState(sharedStore).spaceId ?? null,
      pageLabel: getEgoState(sharedStore).pageLabel ?? null,
      output: "",
      exitCode: null,
      frameCount: 0,
      timingMode: "realtime",
      frames: [],
      totalCls: 0,
      error: outCheck.error,
    };
  }
  const stripPath = outCheck.path;
  const framesMs = normalizeFramesMs(opts.framesMs);
  const tempFramePaths = framesMs.map((ms, i) => makeTempPngPath(`frame-${i}-${ms}ms`));
  const saved = getEgoState(sharedStore);

  try {
    const normalizedAction = opts.action ?? (
      typeof opts.triggerSelector === "string" && opts.triggerSelector.trim()
        ? { click: opts.triggerSelector.trim() }
        : undefined
    );
    const vpExtracted = extractViewportOpts(opts);
    const effectiveStripWidth = vpExtracted.viewportWidth ?? DEFAULT_EGO_DESKTOP_VIEWPORT.width;
    const effectiveStripHeight = vpExtracted.viewportHeight ?? DEFAULT_EGO_DESKTOP_VIEWPORT.height;
    const jsBody = buildEgoCaptureStripScript({
      url: opts.url,
      action: normalizedAction,
      framesMs,
      framePaths: tempFramePaths,
      selector: opts.selector,
      viewportWidth: effectiveStripWidth,
      viewportHeight: effectiveStripHeight,
      viewportMobile: vpExtracted.viewportMobile,
      scrub: opts.scrub,
      savedRefs: getSavedTabRefs(saved, opts.page),
    });
    const base = await runEgoBrowser(jsBody, { ...opts, screenshot: false }, sharedStore, signal);
    if (!base.ok) {
      return {
        ...base,
        output: redactSecretsText(base.output),
        ...(base.stderr ? { stderr: redactSecretsText(base.stderr) } : {}),
        ...(base.error ? { error: redactSecretsText(base.error) } : {}),
        frameCount: 0,
        timingMode: "realtime",
        frames: [],
        totalCls: 0,
      };
    }

    const rawVal = base.value && typeof base.value === "object" && !Array.isArray(base.value)
      ? (base.value as Record<string, unknown>)
      : {};
    const timingMode = rawVal.timingMode === "waapi-scrub" ? "waapi-scrub" : "realtime";
    const rawFrames = Array.isArray(rawVal.frames) ? (rawVal.frames as Array<Record<string, unknown>>) : [];
    if (rawFrames.length === 0) {
      return {
        ...base,
        ok: false,
        output: redactSecretsText(base.output),
        frameCount: 0,
        timingMode,
        frames: [],
        totalCls: 0,
        error: "ego.captureStrip produced 0 frames",
      };
    }

    const stitchInputs: Array<{ png: Buffer; label: string; badge?: string }> = [];
    const frames: EgoStripFrameTelemetry[] = [];
    let totalCls = 0;

    for (let i = 0; i < rawFrames.length; i++) {
      const rf = rawFrames[i]!;
      const fp = typeof rf.framePath === "string" && rf.framePath ? rf.framePath : tempFramePaths[i]!;
      const valid = validateScreenshotPath(fp, opts.cwd);
      if (!valid.ok) {
        return {
          ...base,
          ok: false,
          output: redactSecretsText(base.output),
          frameCount: 0,
          timingMode,
          frames: [],
          totalCls: 0,
          error: valid.error,
        };
      }
      if (!existsSync(valid.path)) {
        return {
          ...base,
          ok: false,
          output: redactSecretsText(base.output),
          frameCount: 0,
          timingMode,
          frames: [],
          totalCls: 0,
          error: `Captured strip frame not found: ${fp}`,
        };
      }
      const pngBuf = readFileSync(valid.path);
      if (!isPngBuffer(pngBuf)) {
        return {
          ...base,
          ok: false,
          output: redactSecretsText(base.output),
          frameCount: 0,
          timingMode,
          frames: [],
          totalCls: 0,
          error: `Refused strip frame '${fp}': failed PNG magic-byte verification`,
        };
      }
      const ms = Number(rf.ms ?? framesMs[i] ?? 0);
      const clsDelta = Math.max(0, Number(rf.clsDelta ?? 0));
      totalCls = Math.round((totalCls + clsDelta) * 10000) / 10000;
      const changedRects = redactSecretsValue(Array.isArray(rf.changedRects) ? (rf.changedRects as EgoStripChangedRect[]) : []);
      const activeAnimations = redactSecretsValue(Array.isArray(rf.activeAnimations) ? (rf.activeAnimations as EgoStripActiveAnimation[]) : []);
      const offscreenClippedCount = Math.max(0, Number(rf.offscreenClippedCount ?? 0));

      frames.push({ ms, changedRects, clsDelta, offscreenClippedCount, activeAnimations });
      const badge = clsDelta > 0
        ? `CLS:${clsDelta.toFixed(2)}`
        : offscreenClippedCount > 0
          ? `CLIP:${offscreenClippedCount}`
          : activeAnimations.length > 0
            ? `ANIM:${activeAnimations.length}`
            : undefined;
      stitchInputs.push({ png: pngBuf, label: `t=${ms}ms`, badge });
    }

    const stitched = stitchPngStrip(stitchInputs, { maxTileWidth: opts.maxTileWidth });
    if (!isPngBuffer(stitched.png)) {
      throw new Error("Stitched contact-sheet strip failed PNG magic-byte verification");
    }
    writeFileSync(stripPath, stitched.png);
    const shotCheck = readScreenshotBlock(stripPath, opts.cwd);
    if (!shotCheck.ok) {
      return {
        ...base,
        ok: false,
        output: redactSecretsText(base.output),
        frameCount: frames.length,
        timingMode,
        frames,
        totalCls,
        error: shotCheck.error,
      };
    }

    const totalChangedRects = frames.reduce((acc, f) => acc + f.changedRects.length, 0);
    const activeAnimCount = frames.reduce((acc, f) => acc + f.activeAnimations.length, 0);
    const stripSummary = `[EGO CAPTURE STRIP] ${frames.length} frames (${frames.map((f) => `${f.ms}ms`).join(", ")}) | mode=${timingMode} | changedRects=${totalChangedRects} | activeAnimations=${activeAnimCount} | totalCls=${totalCls}`;
    return {
      ...base,
      ok: true,
      output: redactSecretsText(base.output),
      ...(base.stderr ? { stderr: redactSecretsText(base.stderr) } : {}),
      frameCount: frames.length,
      timingMode,
      frames,
      totalCls,
      stripPath: shotCheck.resolvedPath,
      stripWidth: stitched.width,
      stripHeight: stitched.height,
      screenshotPath: shotCheck.resolvedPath,
      image: shotCheck.block,
      text: stripSummary,
      value: undefined,
    };
  } catch (err) {
    return {
      ok: false,
      spaceId: saved.spaceId ?? null,
      pageLabel: saved.pageLabel ?? null,
      output: "",
      exitCode: null,
      frameCount: 0,
      timingMode: "realtime",
      frames: [],
      totalCls: 0,
      error: redactSecretsText(err instanceof Error ? err.message : String(err)),
    };
  } finally {
    safeUnlinkTempFiles(tempFramePaths, stripPath);
  }
}

// ============================================================================
// 2. Deterministic Bounding-Box Cropped Before/After Visual Diff (ego.visualDiff)
// ============================================================================

export interface EgoVisualDiffOptions extends EgoRunOptions {
  beforeUrl?: string;
  afterUrl?: string;
  url?: string;
  baselineId?: string;
  action?: EgoActionInput;
  beforeAction?: EgoActionInput;
  afterAction?: EgoActionInput;
  viewport?: EgoViewportSpec;
  viewports?: Array<number | { name?: string; width: number; height?: number; mobile?: boolean }>;
  viewportWidth?: number;
  viewportHeight?: number;
  dark?: boolean;
  selector?: string;
  padding?: number;
  threshold?: number;
  clusterGap?: number;
  maxClusters?: number;
  maxPanelWidth?: number;
  compositePath?: string;
}

export interface EgoVisualDiffViewportSummary {
  width: number;
  height: number;
  diffRatio: number;
  changedPixelCount: number;
  totalPixels: number;
  clusterCount: number;
  cropRect: Rect;
}

export interface EgoVisualDiffResult extends EgoRunResult {
  diffRatio: number;
  changedPixelCount: number;
  totalPixels: number;
  changedClusters: VisualDiffCluster[];
  cropRect?: Rect;
  viewports?: EgoVisualDiffViewportSummary[];
  frozenAnimations: boolean;
  compositePath?: string;
}

function normalizeBaselineUrlKey(rawUrl: string): string {
  return String(rawUrl || "").trim().replace(/\/+$/, "");
}

const DEFAULT_EGO_DESKTOP_VIEWPORT: { name: string; width: number; height: number; mobile?: boolean } = {
  name: "desktop",
  width: 1280,
  height: 800,
};

function normalizeDiffViewports(
  opts: {
    viewports?: Array<number | { name?: string; width: number; height?: number; mobile?: boolean }>;
    viewport?: EgoViewportSpec;
    viewportWidth?: number;
    viewportHeight?: number;
  },
): Array<{ name?: string; width: number; height: number; mobile?: boolean }> {
  if (Array.isArray(opts.viewports) && opts.viewports.length > 0) {
    const list: Array<{ name?: string; width: number; height: number; mobile?: boolean }> = [];
    for (const entry of opts.viewports.slice(0, 4)) {
      if (typeof entry === "number" && Number.isFinite(entry) && entry > 0) {
        const w = Math.floor(entry);
        list.push({ width: w, height: w <= 480 ? 844 : 800 });
      } else if (entry && typeof entry === "object") {
        const w = Math.floor(Number(entry.width));
        const h = Math.floor(Number(entry.height ?? (w <= 480 ? 844 : 800)));
        if (Number.isFinite(w) && w > 0 && Number.isFinite(h) && h > 0) {
          list.push({
            ...(typeof entry.name === "string" && entry.name.trim() ? { name: entry.name.trim() } : {}),
            width: w,
            height: h,
            ...(typeof entry.mobile === "boolean" ? { mobile: entry.mobile } : {}),
          });
        }
      }
    }
    if (list.length > 0) return list;
  }
  const single = extractViewportOpts(opts);
  if (single.viewportWidth) {
    const w = single.viewportWidth;
    const h = single.viewportHeight ?? (w <= 480 ? 844 : 800);
    return [{ width: w, height: h, ...(single.viewportMobile !== undefined ? { mobile: single.viewportMobile } : {}) }];
  }
  return [{ ...DEFAULT_EGO_DESKTOP_VIEWPORT }];
}

export function buildEgoVisualDiffScript(options: {
  beforeUrl?: string;
  afterUrl?: string;
  url?: string;
  beforeAction?: EgoActionInput;
  afterAction?: EgoActionInput;
  dark?: boolean;
  selector?: string;
  skipBeforeCapture?: boolean;
  captures: Array<{ viewport: { width: number; height: number; mobile?: boolean } | null; beforePath: string; afterPath: string }>;
  savedRefs?: Record<string, EgoSavedRef>;
}): string {
  const cfg = JSON.stringify({
    beforeUrl: typeof options.beforeUrl === "string" && options.beforeUrl.trim() ? options.beforeUrl.trim() : null,
    afterUrl: typeof options.afterUrl === "string" && options.afterUrl.trim() ? options.afterUrl.trim() : null,
    url: typeof options.url === "string" && options.url.trim() ? options.url.trim() : null,
    beforeAction: options.beforeAction ?? null,
    afterAction: options.afterAction ?? null,
    dark: typeof options.dark === "boolean" ? options.dark : null,
    selector: typeof options.selector === "string" && options.selector.trim() ? options.selector.trim() : null,
    skipBeforeCapture: options.skipBeforeCapture === true,
    captures: options.captures,
    savedRefs: options.savedRefs ?? {},
  });

  return [
    `const __DIFF_CFG__ = ${cfg};`,
    `if (!page || typeof page.evaluate !== "function") {`,
    `  throw new Error("ego.visualDiff() requires an active browser page");`,
    `}`,
    EGO_ACTION_RUNNER_JS,
    EGO_VIEWPORT_MEDIA_HELPERS_JS,
    `const __freezeAndStyle = async () => {`,
    `  await __egoSetEmulatedMedia(page, {`,
    `    reducedMotion: "reduce",`,
    `    ...(__DIFF_CFG__.dark !== null ? { colorScheme: __DIFF_CFG__.dark ? "dark" : "light" } : {}),`,
    `  });`,
    `  return await page.evaluate((darkMode) => {`,
    `    const STYLE_ID = "__jeito_visual_diff_freeze__";`,
    `    let styleEl = document.getElementById(STYLE_ID);`,
    `    if (!styleEl) {`,
    `      styleEl = document.createElement("style");`,
    `      styleEl.id = STYLE_ID;`,
    `      styleEl.textContent = "*, *::before, *::after { animation-play-state: paused !important; transition: none !important; animation-duration: 0s !important; transition-duration: 0s !important; scroll-behavior: auto !important; caret-color: transparent !important; }" + (darkMode === true ? " :root { color-scheme: dark; }" : darkMode === false ? " :root { color-scheme: light; }" : "");`,
    `      (document.head || document.documentElement)?.appendChild(styleEl);`,
    `    }`,
    `    return true;`,
    `  }, __DIFF_CFG__.dark);`,
    `};`,
    `const __collectDomSources = async (selector) => {`,
    `  return await page.evaluate((sel) => {`,
    EGO_FRAMEWORK_SOURCE_HELPERS_JS,
    `    const root = sel ? document.querySelector(sel) : document;`,
    `    const rootRect = sel && root && typeof root.getBoundingClientRect === "function" ? root.getBoundingClientRect() : null;`,
    `    const vw = Number(window.innerWidth || document.documentElement?.clientWidth || 0);`,
    `    const vh = Number(window.innerHeight || document.documentElement?.clientHeight || 0);`,
    `    const all = root && typeof root.querySelectorAll === "function" ? Array.from(root.querySelectorAll("*")) : [];`,
    `    if (sel && root && root !== document) all.unshift(root);`,
    `    const boxes = [];`,
    `    for (const el of all) {`,
    `      if (boxes.length >= 250) break;`,
    `      if (!el || typeof el.getBoundingClientRect !== "function") continue;`,
    `      const st = typeof window.getComputedStyle === "function" ? window.getComputedStyle(el) : null;`,
    `      if (st && (st.display === "none" || st.visibility === "hidden")) continue;`,
    `      const r = el.getBoundingClientRect();`,
    `      if (Number(r.width || 0) <= 0 || Number(r.height || 0) <= 0) continue;`,
    `      const fw = resolveFrameworkSource(el);`,
    `      if (!fw || !fw.source) continue;`,
    `      boxes.push({`,
    `        rect: {`,
    `          x: Number(r.x ?? r.left ?? 0) - (rootRect ? Number(rootRect.x ?? rootRect.left ?? 0) : 0),`,
    `          y: Number(r.y ?? r.top ?? 0) - (rootRect ? Number(rootRect.y ?? rootRect.top ?? 0) : 0),`,
    `          width: Number(r.width || 0),`,
    `          height: Number(r.height || 0),`,
    `        },`,
    `        source: fw.source,`,
    `        ...(fw.component ? { component: fw.component } : {}),`,
    `        ...(fw.framework ? { framework: fw.framework } : {}),`,
    `      });`,
    `    }`,
    `    return {`,
    `      boxes,`,
    `      viewport: { width: vw, height: vh },`,
    `      selectorRect: rootRect ? { x: Number(rootRect.x ?? rootRect.left ?? 0), y: Number(rootRect.y ?? rootRect.top ?? 0), width: Number(rootRect.width || 0), height: Number(rootRect.height || 0) } : null,`,
    `    };`,
    `  }, selector);`,
    `};`,
    `const __captureStateShot = async (destPath, selector) => {`,
    `  if (selector && typeof page.locator === "function") {`,
    `    try {`,
    `      const loc = page.locator(selector);`,
    `      if (loc && typeof loc.screenshot === "function") {`,
    `        const r = await loc.screenshot({ path: destPath });`,
    `        return { path: (typeof r === "string" && r) ? r : destPath, croppedByLocator: true };`,
    `      }`,
    `    } catch {}`,
    `  }`,
    `  if (typeof page.screenshot !== "function") throw new Error("page.screenshot is unavailable");`,
    `  const res = await page.screenshot({ path: destPath });`,
    `  return { path: (typeof res === "string" && res) ? res : destPath, croppedByLocator: false };`,
    `};`,
    ``,
    `const __results = [];`,
    `let __frozen = false;`,
    `for (const cap of __DIFF_CFG__.captures) {`,
    `  if (cap.viewport) {`,
    `    await __egoSetViewport(page, cap.viewport.width, cap.viewport.height, cap.viewport.mobile);`,
    `  }`,
    `  let beforeDom = null;`,
    `  let beforeShot = { path: cap.beforePath, croppedByLocator: false };`,
    `  if (__DIFF_CFG__.skipBeforeCapture) {`,
    `    const curTargetUrl = __DIFF_CFG__.afterUrl || __DIFF_CFG__.url;`,
    `    if (curTargetUrl && typeof page.goto === "function") {`,
    `      try { await page.goto(curTargetUrl, { waitUntil: "domcontentloaded" }); }`,
    `      catch { await page.goto(curTargetUrl); }`,
    `      if (cap.viewport) await __egoSetViewport(page, cap.viewport.width, cap.viewport.height, cap.viewport.mobile);`,
    `    }`,
    `    __frozen = (await __freezeAndStyle()) || __frozen;`,
    `  } else {`,
    `    const beforeTargetUrl = __DIFF_CFG__.beforeUrl || __DIFF_CFG__.url;`,
    `    if (beforeTargetUrl && typeof page.goto === "function") {`,
    `      try { await page.goto(beforeTargetUrl, { waitUntil: "domcontentloaded" }); }`,
    `      catch { await page.goto(beforeTargetUrl); }`,
    `      if (cap.viewport) await __egoSetViewport(page, cap.viewport.width, cap.viewport.height, cap.viewport.mobile);`,
    `    }`,
    `    __frozen = (await __freezeAndStyle()) || __frozen;`,
    `    if (__DIFF_CFG__.beforeAction) {`,
    `      await __egoRunAction(page, __DIFF_CFG__.beforeAction, __DIFF_CFG__.savedRefs);`,
    `      __frozen = (await __freezeAndStyle()) || __frozen;`,
    `    }`,
    `    beforeDom = await __collectDomSources(__DIFF_CFG__.selector);`,
    `    beforeShot = await __captureStateShot(cap.beforePath, __DIFF_CFG__.selector);`,
    `    if (__DIFF_CFG__.afterUrl && typeof page.goto === "function") {`,
    `      try { await page.goto(__DIFF_CFG__.afterUrl, { waitUntil: "domcontentloaded" }); }`,
    `      catch { await page.goto(__DIFF_CFG__.afterUrl); }`,
    `      if (cap.viewport) await __egoSetViewport(page, cap.viewport.width, cap.viewport.height, cap.viewport.mobile);`,
    `      __frozen = (await __freezeAndStyle()) || __frozen;`,
    `    }`,
    `  }`,
    `  if (__DIFF_CFG__.afterAction) {`,
    `    await __egoRunAction(page, __DIFF_CFG__.afterAction, __DIFF_CFG__.savedRefs);`,
    `    __frozen = (await __freezeAndStyle()) || __frozen;`,
    `  }`,
    `  const afterDom = await __collectDomSources(__DIFF_CFG__.selector);`,
    `  const afterShot = await __captureStateShot(cap.afterPath, __DIFF_CFG__.selector);`,
    `  const measuredVp = (afterDom && afterDom.viewport && afterDom.viewport.width > 0 && afterDom.viewport.height > 0)`,
    `    ? afterDom.viewport`,
    `    : ((beforeDom && beforeDom.viewport && beforeDom.viewport.width > 0 && beforeDom.viewport.height > 0) ? beforeDom.viewport : null);`,
    `  __results.push({`,
    `    viewport: measuredVp || cap.viewport || null,`,
    `    beforePath: beforeShot.path,`,
    `    afterPath: afterShot.path,`,
    `    croppedByLocator: Boolean(beforeShot.croppedByLocator && afterShot.croppedByLocator),`,
    `    selectorRect: afterDom?.selectorRect || beforeDom?.selectorRect || null,`,
    `    domSourcesBefore: beforeDom?.boxes || [],`,
    `    domSourcesAfter: afterDom?.boxes || [],`,
    `  });`,
    `}`,
    `return { frozenAnimations: __frozen, captures: __results };`,
  ].join("\n");
}

export async function runEgoVisualDiff(
  opts: EgoVisualDiffOptions,
  sharedStore: CodemodeSharedStore,
  signal?: AbortSignal,
): Promise<EgoVisualDiffResult> {
  const outCheck = resolveOutputPngPath(opts.compositePath, "vdiff", opts.cwd);
  const saved = getEgoState(sharedStore);
  if (!outCheck.ok) {
    return {
      ok: false,
      spaceId: saved.spaceId ?? null,
      pageLabel: saved.pageLabel ?? null,
      output: "",
      exitCode: null,
      diffRatio: 0,
      changedPixelCount: 0,
      totalPixels: 0,
      changedClusters: [],
      frozenAnimations: false,
      error: outCheck.error,
    };
  }
  const effectiveAfterAction = opts.afterAction ?? opts.action;
  const hasDistinctUrls = Boolean(
    (opts.beforeUrl && opts.afterUrl && opts.beforeUrl.trim() !== opts.afterUrl.trim())
    || (opts.beforeUrl && opts.url && opts.beforeUrl.trim() !== opts.url.trim())
    || (opts.url && opts.afterUrl && opts.url.trim() !== opts.afterUrl.trim()),
  );
  const hasAction = Boolean(opts.beforeAction || effectiveAfterAction);
  const explicitBaselineId = typeof opts.baselineId === "string" && opts.baselineId.trim() ? opts.baselineId.trim() : "";
  const sessionBaselineId = !explicitBaselineId && !hasDistinctUrls && !hasAction && typeof opts.url === "string" && opts.url.trim()
    ? saved.baselinesByUrl?.[normalizeBaselineUrlKey(opts.url)]
    : undefined;
  const resolvedBaselineId = explicitBaselineId || sessionBaselineId || "";

  if (!hasDistinctUrls && !hasAction && !resolvedBaselineId) {
    throw new Error(
      "ego.visualDiff() requires a 'before' source (calling with `{ url }` alone would self-diff to 0). "
      + "Lock a baseline first with ego.baselineLock(url, { viewports }), pass { beforeUrl, afterUrl }, or pass { url, action } to diff before/after an interaction.",
    );
  }

  let baselineSnapshot: EgoBaselineSnapshot | undefined;
  if (resolvedBaselineId) {
    if (!EGO_BASELINE_ID_RE.test(resolvedBaselineId)) {
      throw new Error(`ego.visualDiff(): invalid baselineId '${resolvedBaselineId}'`);
    }
    const bJsonPath = join(resolveEgoBaselinesDir(), `${resolvedBaselineId}.json`);
    if (!existsSync(bJsonPath)) {
      throw new Error(`ego.visualDiff(): baseline '${resolvedBaselineId}' not found at ${bJsonPath}. Run ego.baselineLock(url, { viewports }) first.`);
    }
    baselineSnapshot = JSON.parse(readFileSync(bJsonPath, "utf8")) as EgoBaselineSnapshot;
    const validShots = (baselineSnapshot.screenshots ?? []).filter((s) => s && typeof s.path === "string" && existsSync(s.path));
    if (validShots.length === 0 && !(baselineSnapshot.screenshotPath && existsSync(baselineSnapshot.screenshotPath))) {
      throw new Error(`ego.visualDiff(): baseline '${resolvedBaselineId}' has no persisted PNG screenshots to diff against.`);
    }
  }

  const compositePath = outCheck.path;
  const hasRequestedViewports = Boolean(
    (Array.isArray(opts.viewports) && opts.viewports.length > 0)
    || opts.viewport
    || (typeof opts.viewportWidth === "number" && opts.viewportWidth > 0),
  );
  const vps = baselineSnapshot && !hasRequestedViewports && Array.isArray(baselineSnapshot.screenshots) && baselineSnapshot.screenshots.length > 0
    ? baselineSnapshot.screenshots.map((s) => (s.width > 0 && s.height > 0 ? { width: s.width, height: s.height } : null))
    : normalizeDiffViewports(opts);

  const matchBaselineShotPath = (vp: { width: number; height: number } | null, idx: number): string => {
    const shots = (baselineSnapshot?.screenshots ?? []).filter((s) => s && typeof s.path === "string" && existsSync(s.path));
    if (vp && shots.length > 0) {
      const exact = shots.find((s) => s.width === vp.width && s.height === vp.height);
      if (exact) return exact.path;
      const byW = shots.find((s) => s.width === vp.width);
      if (byW) return byW.path;
    }
    if (shots[idx]) return shots[idx]!.path;
    if (shots[0]) return shots[0]!.path;
    if (baselineSnapshot?.screenshotPath && existsSync(baselineSnapshot.screenshotPath)) {
      return baselineSnapshot.screenshotPath;
    }
    throw new Error(`ego.visualDiff(): no baseline PNG found for viewport ${vp ? `${vp.width}x${vp.height}` : "default"} in baseline '${resolvedBaselineId}'`);
  };

  const useBaselineBefore = Boolean(baselineSnapshot);
  const captures = vps.map((viewport, i) => ({
    viewport,
    beforePath: useBaselineBefore ? matchBaselineShotPath(viewport, i) : makeTempPngPath(`vdiff-before-${i}`),
    afterPath: makeTempPngPath(`vdiff-after-${i}`),
  }));
  const tempPaths = captures.flatMap((c) => (useBaselineBefore ? [c.afterPath] : [c.beforePath, c.afterPath]));

  try {
    const jsBody = buildEgoVisualDiffScript({
      beforeUrl: opts.beforeUrl,
      afterUrl: opts.afterUrl,
      url: opts.url ?? baselineSnapshot?.url,
      beforeAction: opts.beforeAction,
      afterAction: effectiveAfterAction,
      dark: opts.dark,
      selector: opts.selector,
      skipBeforeCapture: useBaselineBefore,
      captures,
      savedRefs: getSavedTabRefs(saved, opts.page),
    });
    const base = await runEgoBrowser(jsBody, { ...opts, screenshot: false }, sharedStore, signal);
    if (!base.ok) {
      return {
        ...base,
        output: redactSecretsText(base.output),
        ...(base.stderr ? { stderr: redactSecretsText(base.stderr) } : {}),
        ...(base.error ? { error: redactSecretsText(base.error) } : {}),
        diffRatio: 0,
        changedPixelCount: 0,
        totalPixels: 0,
        changedClusters: [],
        frozenAnimations: false,
      };
    }

    const rawVal = base.value && typeof base.value === "object" && !Array.isArray(base.value)
      ? (base.value as Record<string, unknown>)
      : {};
    const frozenAnimations = Boolean(rawVal.frozenAnimations);
    const rawCaptures = Array.isArray(rawVal.captures) ? (rawVal.captures as Array<Record<string, unknown>>) : [];
    if (rawCaptures.length === 0) {
      return {
        ...base,
        ok: false,
        output: redactSecretsText(base.output),
        diffRatio: 0,
        changedPixelCount: 0,
        totalPixels: 0,
        changedClusters: [],
        frozenAnimations,
        error: "ego.visualDiff captured 0 before/after pairs",
      };
    }

    const panelPngs: Buffer[] = [];
    const viewportSummaries: EgoVisualDiffViewportSummary[] = [];
    const allClusters: VisualDiffCluster[] = [];
    let aggChanged = 0;
    let aggTotal = 0;
    let firstCropRect: Rect | undefined;

    for (let i = 0; i < rawCaptures.length; i++) {
      const rc = rawCaptures[i]!;
      const bPath = typeof rc.beforePath === "string" && rc.beforePath ? rc.beforePath : captures[i]!.beforePath;
      const aPath = typeof rc.afterPath === "string" && rc.afterPath ? rc.afterPath : captures[i]!.afterPath;
      const bCheck = validateScreenshotPath(bPath, opts.cwd);
      const aCheck = validateScreenshotPath(aPath, opts.cwd);
      if (!bCheck.ok || !aCheck.ok) {
        return {
          ...base,
          ok: false,
          output: redactSecretsText(base.output),
          diffRatio: 0,
          changedPixelCount: 0,
          totalPixels: 0,
          changedClusters: [],
          frozenAnimations,
          error: !bCheck.ok ? bCheck.error : (!aCheck.ok ? aCheck.error : "Invalid visual diff screenshot path"),
        };
      }
      if (!existsSync(bCheck.path) || !existsSync(aCheck.path)) {
        return {
          ...base,
          ok: false,
          output: redactSecretsText(base.output),
          diffRatio: 0,
          changedPixelCount: 0,
          totalPixels: 0,
          changedClusters: [],
          frozenAnimations,
          error: `Visual diff screenshot not found (${bPath} / ${aPath})`,
        };
      }
      let bBuf: Buffer = readFileSync(bCheck.path);
      let aBuf: Buffer = readFileSync(aCheck.path);
      if (!isPngBuffer(bBuf) || !isPngBuffer(aBuf)) {
        return {
          ...base,
          ok: false,
          output: redactSecretsText(base.output),
          diffRatio: 0,
          changedPixelCount: 0,
          totalPixels: 0,
          changedClusters: [],
          frozenAnimations,
          error: "Refused visual diff screenshot: failed PNG magic-byte verification",
        };
      }

      // If selector was requested but page.locator().screenshot() wasn't available, crop full screenshots to selectorRect (scaled by actual DPR)
      const selRect = rc.selectorRect && typeof rc.selectorRect === "object" ? (rc.selectorRect as Rect) : null;
      const rawVp = rc.viewport && typeof rc.viewport === "object" ? (rc.viewport as { width?: number; height?: number }) : null;
      if (opts.selector && !rc.croppedByLocator && selRect && selRect.width > 0 && selRect.height > 0) {
        const bImg = decodePng(bBuf);
        const aImg = decodePng(aBuf);
        const scaleRect = (img: { width: number; height: number }): Rect => {
          const sx = rawVp && Number(rawVp.width) > 0 ? img.width / Number(rawVp.width) : 1;
          const sy = rawVp && Number(rawVp.height) > 0 ? img.height / Number(rawVp.height) : 1;
          return {
            x: Math.round(selRect.x * sx),
            y: Math.round(selRect.y * sy),
            width: Math.max(1, Math.round(selRect.width * sx)),
            height: Math.max(1, Math.round(selRect.height * sy)),
          };
        };
        const bRect = scaleRect(bImg);
        const aRect = scaleRect(aImg);
        if (bRect.x < bImg.width && bRect.y < bImg.height) {
          bBuf = encodePng(cropRgba(bImg, bRect));
        }
        if (aRect.x < aImg.width && aRect.y < aImg.height) {
          aBuf = encodePng(cropRgba(aImg, aRect));
        }
      }
      const domAfter = Array.isArray(rc.domSourcesAfter) ? (rc.domSourcesAfter as DomSourceBox[]) : [];
      const domBefore = Array.isArray(rc.domSourcesBefore) ? (rc.domSourcesBefore as DomSourceBox[]) : [];
      const domSources = domAfter.length > 0 ? domAfter : domBefore;
      const vpObj = rc.viewport && typeof rc.viewport === "object"
        ? (rc.viewport as { width?: number; height?: number })
        : null;
      const cssViewport = vpObj && Number(vpObj.width) > 0 && Number(vpObj.height) > 0 && !opts.selector
        ? { width: Number(vpObj.width), height: Number(vpObj.height) }
        : undefined;
      const labelPrefix = rawCaptures.length > 1 && vpObj && Number(vpObj.width) > 0
        ? `${Math.floor(Number(vpObj.width))}px`
        : undefined;

      const diffRes = computeVisualDiffPng(bBuf, aBuf, {
        threshold: opts.threshold,
        clusterGap: opts.clusterGap,
        padding: opts.padding,
        maxClusters: opts.maxClusters,
        maxPanelWidth: opts.maxPanelWidth,
        domSources,
        cssViewport,
        labelPrefix,
      });

      panelPngs.push(diffRes.compositePng);
      aggChanged += diffRes.changedPixelCount;
      aggTotal += diffRes.totalPixels;
      if (!firstCropRect) firstCropRect = diffRes.cropRect;
      const vpWidth = vpObj && Number(vpObj.width) > 0 ? Math.floor(Number(vpObj.width)) : diffRes.width;
      const vpHeight = vpObj && Number(vpObj.height) > 0 ? Math.floor(Number(vpObj.height)) : diffRes.height;
      const vpTag = `${vpWidth}x${vpHeight}`;
      for (const cl of diffRes.changedClusters) {
        allClusters.push({ ...redactSecretsValue(cl), viewport: vpTag });
      }
      viewportSummaries.push({
        width: vpWidth,
        height: vpHeight,
        diffRatio: diffRes.diffRatio,
        changedPixelCount: diffRes.changedPixelCount,
        totalPixels: diffRes.totalPixels,
        clusterCount: diffRes.changedClusters.length,
        cropRect: diffRes.cropRect,
      });
    }

    const finalPng = panelPngs.length === 1 ? panelPngs[0]! : stackPngsVertically(panelPngs);
    if (!isPngBuffer(finalPng)) {
      throw new Error("Visual diff composite failed PNG magic-byte verification");
    }
    writeFileSync(compositePath, finalPng);
    const shotCheck = readScreenshotBlock(compositePath, opts.cwd);
    if (!shotCheck.ok) {
      return {
        ...base,
        ok: false,
        output: redactSecretsText(base.output),
        diffRatio: aggTotal > 0 ? aggChanged / aggTotal : 0,
        changedPixelCount: aggChanged,
        totalPixels: aggTotal,
        changedClusters: allClusters,
        frozenAnimations,
        error: shotCheck.error,
      };
    }

    const totalDiffRatio = aggTotal > 0 ? aggChanged / aggTotal : 0;
    const vpSummaryText = viewportSummaries
      .map((v) => `${v.width}x${v.height}: ${(v.diffRatio * 100).toFixed(2)}% (${v.changedPixelCount}px, ${v.clusterCount} clusters)`)
      .join(" | ");
    const diffText = `[EGO VISUAL DIFF]${resolvedBaselineId ? ` baseline=${resolvedBaselineId}` : ""} diffRatio=${totalDiffRatio.toFixed(5)} (${aggChanged}/${aggTotal}px, ${allClusters.length} cluster(s))${vpSummaryText ? ` | ${vpSummaryText}` : ""}`;
    return {
      ...base,
      ok: true,
      output: redactSecretsText(base.output),
      ...(base.stderr ? { stderr: redactSecretsText(base.stderr) } : {}),
      diffRatio: totalDiffRatio,
      changedPixelCount: aggChanged,
      totalPixels: aggTotal,
      changedClusters: allClusters,
      ...(firstCropRect ? { cropRect: firstCropRect } : {}),
      ...(viewportSummaries.length > 0 ? { viewports: viewportSummaries } : {}),
      frozenAnimations,
      compositePath: shotCheck.resolvedPath,
      screenshotPath: shotCheck.resolvedPath,
      image: shotCheck.block,
      text: diffText,
      value: undefined,
    };
  } catch (err) {
    return {
      ok: false,
      spaceId: saved.spaceId ?? null,
      pageLabel: saved.pageLabel ?? null,
      output: "",
      exitCode: null,
      diffRatio: 0,
      changedPixelCount: 0,
      totalPixels: 0,
      changedClusters: [],
      frozenAnimations: false,
      error: redactSecretsText(err instanceof Error ? err.message : String(err)),
    };
  } finally {
    safeUnlinkTempFiles(tempPaths, compositePath);
  }
}

// ============================================================================
// 3. agent-browser-Style @e1..@eN Compact Snapshot & Action (ego.snapshot / ego.act)
// ============================================================================

export const EGO_SNAPSHOT_INTERACTIVE_SELECTOR =
  'a, button, input, select, textarea, [role="button"], [role="tab"], [role="menuitem"], [role="option"], [role="checkbox"], [role="switch"], [role="combobox"], [role="dialog"], [role="link"], [role="radio"], [role="slider"], [role="textbox"], [tabindex], [contenteditable]';

export interface EgoSnapshotOptions extends EgoRunOptions {
  url?: string;
  selector?: string;
  includeCursorPointer?: boolean;
  maxElements?: number;
  maxTokens?: number;
  viewportWidth?: number;
  viewportHeight?: number;
}

export interface EgoSnapshotElement {
  ref: string;
  attrId: string;
  tag: string;
  role?: string;
  type?: string;
  text?: string;
  label?: string;
  ariaLabel?: string;
  name?: string;
  placeholder?: string;
  value?: string;
  dataDate?: string;
  dataTime?: string;
  dataTestId?: string;
  dataValue?: string;
  sensitive?: boolean;
  cursorPointer?: boolean;
  disabled?: boolean;
  checked?: boolean;
  source?: string;
  component?: string;
  framework?: "react" | "vue" | "svelte";
  rect: Rect;
}

export interface EgoSnapshotResult extends EgoRunResult {
  count: number;
  elements: EgoSnapshotElement[];
  refs: Record<string, EgoSavedRef>;
  snapshot: string;
  estimatedTokens: number;
  truncated: boolean;
  omittedCount: number;
  url?: string;
  title?: string;
}

export function buildEgoSnapshotScript(options: {
  url?: string;
  selector?: string;
  includeCursorPointer?: boolean;
  maxElements?: number;
  maxTokens?: number;
  viewportWidth?: number;
  viewportHeight?: number;
} = {}): string {
  const maxTokens = Math.max(256, Math.min(EGO_SNAPSHOT_HARD_MAX_TOKENS, Math.floor(Number(options.maxTokens) || EGO_SNAPSHOT_DEFAULT_MAX_TOKENS)));
  const cfg = JSON.stringify({
    url: typeof options.url === "string" && options.url.trim() ? options.url.trim() : null,
    selector: typeof options.selector === "string" && options.selector.trim() ? options.selector.trim() : null,
    includeCursorPointer: options.includeCursorPointer !== false,
    maxElements: Math.max(1, Math.min(300, Math.floor(Number(options.maxElements) || 160))),
    maxChars: maxTokens * 4,
    interactiveSelector: EGO_SNAPSHOT_INTERACTIVE_SELECTOR,
    viewportWidth: typeof options.viewportWidth === "number" && Number.isFinite(options.viewportWidth) && options.viewportWidth > 0
      ? Math.floor(options.viewportWidth) : null,
    viewportHeight: typeof options.viewportHeight === "number" && Number.isFinite(options.viewportHeight) && options.viewportHeight > 0
      ? Math.floor(options.viewportHeight) : null,
  });

  return [
    `const __SNAP_CFG__ = ${cfg};`,
    `if (!page || typeof page.evaluate !== "function") {`,
    `  throw new Error("ego.snapshot() requires an active browser page");`,
    `}`,
    EGO_VIEWPORT_MEDIA_HELPERS_JS,
    `if (__SNAP_CFG__.viewportWidth || __SNAP_CFG__.viewportHeight) {`,
    `  const cur = typeof page.viewportSize === "function" ? page.viewportSize() : null;`,
    `  const vw = __SNAP_CFG__.viewportWidth || (cur && cur.width) || 1280;`,
    `  const vh = __SNAP_CFG__.viewportHeight || (cur && cur.height) || 800;`,
    `  await __egoSetViewport(page, vw, vh);`,
    `}`,
    `if (__SNAP_CFG__.url && typeof page.goto === "function") {`,
    `  try { await page.goto(__SNAP_CFG__.url, { waitUntil: "domcontentloaded" }); }`,
    `  catch { await page.goto(__SNAP_CFG__.url); }`,
    `  if (__SNAP_CFG__.viewportWidth || __SNAP_CFG__.viewportHeight) {`,
    `    const cur = typeof page.viewportSize === "function" ? page.viewportSize() : null;`,
    `    const vw = __SNAP_CFG__.viewportWidth || (cur && cur.width) || 1280;`,
    `    const vh = __SNAP_CFG__.viewportHeight || (cur && cur.height) || 800;`,
    `    await __egoSetViewport(page, vw, vh);`,
    `  }`,
    `}`,
    `return await page.evaluate((cfg) => {`,
    EGO_FRAMEWORK_SOURCE_HELPERS_JS,
    `  const root = cfg.selector ? document.querySelector(cfg.selector) : document;`,
    `  if (!root || typeof root.querySelectorAll !== "function") {`,
    `    return { elements: [], snapshot: "", truncated: false, omittedCount: 0, url: window.location?.href, title: document.title };`,
    `  }`,
    `  // Clear stale ephemeral data-jeito-ref stamps before reassigning`,
    `  try {`,
    `    for (const prev of Array.from(root.querySelectorAll("[data-jeito-ref]"))) {`,
    `      prev.removeAttribute?.("data-jeito-ref");`,
    `    }`,
    `  } catch {}`,
    `  const isHiddenTree = (el) => {`,
    `    let cur = el;`,
    `    for (let up = 0; cur && up < 12; up++, cur = cur.parentElement) {`,
    `      if (cur.hidden === true) return true;`,
    `      if (cur.getAttribute?.("aria-hidden") === "true") return true;`,
    `      const st = typeof window.getComputedStyle === "function" ? window.getComputedStyle(cur) : null;`,
    `      if (st && (st.display === "none" || st.visibility === "hidden" || st.opacity === "0")) return true;`,
    `    }`,
    `    return false;`,
    `  };`,
    EGO_IS_SENSITIVE_HELPER_JS,
    `  const orderedCandidates = [];`,
    `  const seen = new Set();`,
    `  const interactiveSet = new Set(Array.from(root.querySelectorAll(cfg.interactiveSelector)));`,
    `  const scanPool = cfg.includeCursorPointer ? Array.from(root.querySelectorAll("*")) : Array.from(interactiveSet);`,
    `  for (const el of scanPool) {`,
    `    if (!el || seen.has(el)) continue;`,
    `    const isStd = interactiveSet.has(el);`,
    `    const st = typeof window.getComputedStyle === "function" ? window.getComputedStyle(el) : null;`,
    `    const isPointer = Boolean(cfg.includeCursorPointer && st && st.cursor === "pointer");`,
    `    if (!isStd && !isPointer) continue;`,
    `    seen.add(el);`,
    `    orderedCandidates.push({ el, isPointer: !isStd && isPointer });`,
    `  }`,
    `  const elements = [];`,
    `  const lines = [];`,
    `  let usedChars = 0;`,
    `  let truncated = false;`,
    `  let omittedCount = 0;`,
    `  for (const cand of orderedCandidates) {`,
    `    const el = cand.el;`,
    `    if (isHiddenTree(el)) continue;`,
    `    const r = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : { x: 0, y: 0, width: 0, height: 0 };`,
    `    const w = Math.round(Number(r.width || 0) * 10) / 10;`,
    `    const h = Math.round(Number(r.height || 0) * 10) / 10;`,
    `    if (w <= 0 && h <= 0) continue;`,
    `    if (elements.length >= cfg.maxElements) { truncated = true; omittedCount++; continue; }`,
    `    const tag = String(el.tagName || "div").toLowerCase();`,
    `    const role = (typeof el.getAttribute === "function" ? el.getAttribute("role") : null) || undefined;`,
    `    const inputType = (tag === "input" ? String(el.getAttribute?.("type") || el.type || "text").toLowerCase() : undefined);`,
    `    const sensitive = isSensitiveEl(el, inputType);`,
    `    const ariaLabel = String(el.getAttribute?.("aria-label") || "").replace(/\\s+/g, " ").trim();`,
    `    const placeholder = String(el.getAttribute?.("placeholder") || "").replace(/\\s+/g, " ").trim();`,
    `    const nameAttr = String(el.getAttribute?.("name") || "").trim();`,
    `    const dataDate = String(el.getAttribute?.("data-date") || "").trim().slice(0, 64);`,
    `    const dataTime = String(el.getAttribute?.("data-time") || "").trim().slice(0, 64);`,
    `    const dataTestId = String(el.getAttribute?.("data-testid") || "").trim().slice(0, 64);`,
    `    const dataValue = sensitive ? "" : String(el.getAttribute?.("data-value") || "").trim().slice(0, 64);`,
    `    const rawText = sensitive ? "" : String(el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 80);`,
    `    const label = sensitive`,
    `      ? (ariaLabel || placeholder || nameAttr || "[REDACTED]").slice(0, 80)`,
    `      : (ariaLabel || rawText || placeholder || nameAttr || "").slice(0, 80);`,
    `    let value;`,
    `    const isContentEditable = Boolean(el.isContentEditable === true || el.getAttribute?.("contenteditable") === "" || String(el.getAttribute?.("contenteditable") || "").toLowerCase() === "true");`,
    `    if (tag === "input" || tag === "textarea" || tag === "select") {`,
    `      const rawVal = el.value !== undefined && el.value !== null ? String(el.value) : "";`,
    `      if (sensitive) value = "[REDACTED]";`,
    `      else if (rawVal.length > 0) value = rawVal.slice(0, 80);`,
    `    } else if (sensitive && isContentEditable) {`,
    `      value = "[REDACTED]";`,
    `    }`,
    `    const idx = elements.length + 1;`,
    `    const attrId = "e" + idx;`,
    `    const ref = "@" + attrId;`,
    `    const fw = resolveFrameworkSource(el);`,
    `    const kindBadge = role ? role : (inputType ? tag + ":" + inputType : (cand.isPointer ? tag + ":pointer" : tag));`,
    `    const parts = [ref, "[" + kindBadge + "]"];`,
    `    if (label) parts.push(JSON.stringify(label));`,
    `    if (value !== undefined) parts.push("value=" + JSON.stringify(value));`,
    `    if (ariaLabel) parts.push("aria-label=" + JSON.stringify(ariaLabel.slice(0, 80)));`,
    `    if (dataDate) parts.push("data-date=" + JSON.stringify(dataDate));`,
    `    if (dataTime) parts.push("data-time=" + JSON.stringify(dataTime));`,
    `    if (dataTestId) parts.push("data-testid=" + JSON.stringify(dataTestId));`,
    `    if (dataValue) parts.push("data-value=" + JSON.stringify(dataValue));`,
    `    if (el.disabled) parts.push("disabled");`,
    `    if (typeof el.checked === "boolean" && (inputType === "checkbox" || inputType === "radio" || role === "checkbox" || role === "switch")) parts.push(el.checked ? "checked" : "unchecked");`,
    `    if (fw && fw.source) parts.push("(" + fw.source + ")");`,
    `    const line = parts.join(" ");`,
    `    if (usedChars + line.length + 1 > cfg.maxChars) {`,
    `      truncated = true;`,
    `      omittedCount++;`,
    `      continue;`,
    `    }`,
    `    if (typeof el.setAttribute === "function") el.setAttribute("data-jeito-ref", attrId);`,
    `    usedChars += line.length + 1;`,
    `    lines.push(line);`,
    `    elements.push({`,
    `      ref, attrId, tag,`,
    `      ...(role ? { role } : {}),`,
    `      ...(inputType ? { type: inputType } : {}),`,
    `      ...(rawText && !sensitive ? { text: rawText } : {}),`,
    `      ...(label ? { label } : {}),`,
    `      ...(ariaLabel ? { ariaLabel: ariaLabel.slice(0, 80) } : {}),`,
    `      ...(nameAttr ? { name: nameAttr } : {}),`,
    `      ...(placeholder ? { placeholder } : {}),`,
    `      ...(value !== undefined ? { value } : {}),`,
    `      ...(dataDate ? { dataDate } : {}),`,
    `      ...(dataTime ? { dataTime } : {}),`,
    `      ...(dataTestId ? { dataTestId } : {}),`,
    `      ...(dataValue ? { dataValue } : {}),`,
    `      ...(sensitive ? { sensitive: true } : {}),`,
    `      ...(cand.isPointer ? { cursorPointer: true } : {}),`,
    `      ...(el.disabled ? { disabled: true } : {}),`,
    `      ...(typeof el.checked === "boolean" && (inputType === "checkbox" || inputType === "radio") ? { checked: el.checked } : {}),`,
    `      ...(fw?.source ? { source: fw.source } : {}),`,
    `      ...(fw?.component ? { component: fw.component } : {}),`,
    `      ...(fw?.framework ? { framework: fw.framework } : {}),`,
    `      rect: { x: Math.round(Number(r.x ?? r.left ?? 0) * 10) / 10, y: Math.round(Number(r.y ?? r.top ?? 0) * 10) / 10, width: w, height: h },`,
    `    });`,
    `  }`,
    `  return {`,
    `    elements,`,
    `    snapshot: lines.join("\\n"),`,
    `    truncated,`,
    `    omittedCount,`,
    `    url: typeof window.location?.href === "string" ? window.location.href : undefined,`,
    `    title: typeof document.title === "string" ? document.title : undefined,`,
    `  };`,
    `}, __SNAP_CFG__);`,
  ].join("\n");
}

export async function runEgoSnapshot(
  opts: EgoSnapshotOptions,
  sharedStore: CodemodeSharedStore,
  signal?: AbortSignal,
): Promise<EgoSnapshotResult> {
  const jsBody = buildEgoSnapshotScript({
    url: opts.url,
    selector: opts.selector,
    includeCursorPointer: opts.includeCursorPointer,
    maxElements: opts.maxElements,
    maxTokens: opts.maxTokens,
    viewportWidth: opts.viewportWidth,
    viewportHeight: opts.viewportHeight,
  });
  const base = await runEgoBrowser(jsBody, opts, sharedStore, signal);
  const rawVal = base.value && typeof base.value === "object" && !Array.isArray(base.value)
    ? (base.value as Record<string, unknown>)
    : {};
  const elements = redactSecretsValue(Array.isArray(rawVal.elements) ? (rawVal.elements as EgoSnapshotElement[]) : []);
  const snapshot = redactSecretsText(typeof rawVal.snapshot === "string" ? rawVal.snapshot : "");
  const truncated = Boolean(rawVal.truncated);
  const omittedCount = Math.max(0, Number(rawVal.omittedCount ?? 0));
  const url = typeof rawVal.url === "string" ? redactSecretsText(rawVal.url) : undefined;
  const title = typeof rawVal.title === "string" ? redactSecretsText(rawVal.title) : undefined;

  const refs: Record<string, EgoSavedRef> = {};
  for (const el of elements) {
    refs[el.ref] = {
      ref: el.ref,
      attrId: el.attrId,
      tag: el.tag,
      ...(el.role ? { role: el.role } : {}),
      ...(el.type ? { type: el.type } : {}),
      ...(el.text && !el.sensitive ? { text: el.text } : {}),
      ...(el.label ? { label: el.label } : {}),
      ...(el.name ? { name: el.name } : {}),
      ...(el.placeholder ? { placeholder: el.placeholder } : {}),
      ...(el.source ? { source: el.source } : {}),
      ...(el.component ? { component: el.component } : {}),
      ...(el.framework ? { framework: el.framework } : {}),
      ...(el.sensitive ? { sensitive: true } : {}),
    };
  }

  if (base.ok) {
    const cur = getEgoState(sharedStore);
    const tabKey = typeof opts.page === "string" && opts.page.trim()
      ? opts.page.trim()
      : (base.pageLabel || cur.pageLabel || "main");
    const nowTs = Date.now();
    const nextTabs: Record<string, EgoTabState> = {
      ...(cur.tabs ?? {}),
      [tabKey]: {
        ...(cur.tabs?.[tabKey] ?? {}),
        ...(base.pageLabel ? { pageLabel: base.pageLabel } : {}),
        ...(url ? { url } : {}),
        refs,
        updatedAt: nowTs,
      },
    };
    const updateTopRefs = !opts.page || tabKey === cur.pageLabel;
    sharedStore.set(EGO_STORE_KEY, {
      ...cur,
      ...(updateTopRefs ? { refs } : {}),
      tabs: nextTabs,
      updatedAt: nowTs,
    });
  }

  const estimatedTokens = Math.ceil(Buffer.byteLength(snapshot, "utf8") / 4);
  const { value: _dropSnapVal, ...baseRest } = base;
  const snapResult: EgoSnapshotResult = {
    ...baseRest,
    output: redactSecretsText(baseRest.output),
    ...(base.stderr ? { stderr: redactSecretsText(base.stderr) } : {}),
    ...(base.error ? { error: redactSecretsText(base.error) } : {}),
    count: elements.length,
    elements,
    refs,
    snapshot,
    estimatedTokens,
    truncated,
    omittedCount,
    ...(url ? { url } : {}),
    ...(title ? { title } : {}),
  };
  // Keep `refs` accessible programmatically in-process while omitting the duplicate map from serialized receipts.
  Object.defineProperty(snapResult, "refs", {
    value: refs,
    enumerable: false,
    configurable: true,
  });
  return snapResult;
}

export type EgoActAction =
  | "click"
  | "hover"
  | "focus"
  | { fill: string }
  | { select: string | string[] }
  | { click?: boolean; hover?: boolean; focus?: boolean };

export interface EgoActOptions extends EgoRunOptions {
  ref?: string;
  action?: EgoActAction;
}

export interface EgoActResult extends EgoRunResult {
  ref: string;
  action: string;
  usedFallbackLocator: boolean;
  url?: string;
  title?: string;
  changedTextSummary: string;
}

function normalizeEgoRef(raw: string): { ref: string; attrId: string } | null {
  const m = /^@?(e\d+)$/i.exec(String(raw ?? "").trim());
  if (!m) return null;
  const attrId = m[1]!.toLowerCase();
  return { ref: `@${attrId}`, attrId };
}

function normalizeEgoActAction(action: EgoActAction): { kind: "click" | "hover" | "focus" | "fill" | "select"; value?: string | string[] } | null {
  if (typeof action === "string") {
    const a = action.trim().toLowerCase();
    if (a === "click" || a === "hover" || a === "focus") return { kind: a };
    return null;
  }
  if (action && typeof action === "object") {
    if ("fill" in action && action.fill !== undefined) return { kind: "fill", value: String(action.fill) };
    if ("select" in action && action.select !== undefined) {
      return { kind: "select", value: Array.isArray(action.select) ? action.select.map(String) : String(action.select) };
    }
    if ("click" in action && action.click) return { kind: "click" };
    if ("hover" in action && action.hover) return { kind: "hover" };
    if ("focus" in action && action.focus) return { kind: "focus" };
  }
  return null;
}

export function buildEgoActScript(options: {
  ref: string;
  attrId: string;
  actionKind: "click" | "hover" | "focus" | "fill" | "select";
  actionValue?: string | string[];
  savedRef?: EgoSavedRef;
}): string {
  const cfg = JSON.stringify({
    ref: options.ref,
    attrId: options.attrId,
    actionKind: options.actionKind,
    actionValue: options.actionValue ?? null,
    savedRef: options.savedRef ?? null,
  });

  return [
    `const __ACT_CFG__ = ${cfg};`,
    `if (!page || typeof page.evaluate !== "function") {`,
    `  throw new Error("ego.act() requires an active browser page");`,
    `}`,
    `const __SENS_RE__ = ${EGO_SENSITIVE_FIELD_RE_SRC};`,
    `const __beforeState = await page.evaluate(() => {`,
    `  const SENS_RE = ${EGO_SENSITIVE_FIELD_RE_SRC};`,
    `  const isSens = (c) => {`,
    `    if (!c) return false;`,
    `    const t = String(c.getAttribute?.("type") || c.type || "").toLowerCase();`,
    `    if (t === "password") return true;`,
    `    const p = [c.getAttribute?.("name"), c.id, c.getAttribute?.("autocomplete"), c.getAttribute?.("aria-label"), c.getAttribute?.("placeholder"), c.getAttribute?.("data-testid")].filter(Boolean).join(" ");`,
    `    return SENS_RE.test(p);`,
    `  };`,
    `  const sensitiveSnippets = new Set();`,
    `  if (typeof document.querySelectorAll === "function") {`,
    `    for (const c of Array.from(document.querySelectorAll("textarea, [contenteditable]"))) {`,
    `      if (!isSens(c)) continue;`,
    `      for (const s of [c.value, c.innerText, c.textContent]) {`,
    `        if (typeof s === "string" && s.trim()) {`,
    `          for (const line of s.split(/\\r?\\n/)) { const tr = line.trim(); if (tr) sensitiveSnippets.add(tr); }`,
    `        }`,
    `      }`,
    `    }`,
    `  }`,
    `  const text = String(document.body?.innerText || document.body?.textContent || "")`,
    `    .split(/\\r?\\n/).map((l) => l.trim()).filter((l) => Boolean(l) && !sensitiveSnippets.has(l)).slice(0, 200);`,
    `  return { url: typeof window.location?.href === "string" ? window.location.href : "", text };`,
    `});`,
    `const __sel = '[data-jeito-ref="' + __ACT_CFG__.attrId + '"]';`,
    `const __located = await page.evaluate((cfg) => {`,
    `  const SENS_RE = ${EGO_SENSITIVE_FIELD_RE_SRC};`,
    `  const isSens = (c) => {`,
    `    if (!c) return false;`,
    `    const t = String(c.getAttribute?.("type") || c.type || "").toLowerCase();`,
    `    if (t === "password") return true;`,
    `    const p = [c.getAttribute?.("name"), c.id, c.getAttribute?.("autocomplete"), c.getAttribute?.("aria-label"), c.getAttribute?.("placeholder"), c.getAttribute?.("data-testid")].filter(Boolean).join(" ");`,
    `    return SENS_RE.test(p);`,
    `  };`,
    `  let el = document.querySelector('[data-jeito-ref="' + cfg.attrId + '"]');`,
    `  let usedFallbackLocator = false;`,
    `  if (!el && cfg.savedRef) {`,
    `    const saved = cfg.savedRef;`,
    `    const norm = (s) => String(s || "").replace(/\\s+/g, " ").trim().toLowerCase();`,
    `    const wantLabel = norm(saved.label || (saved.sensitive ? "" : saved.text) || saved.placeholder || saved.name);`,
    `    const pool = Array.from(document.querySelectorAll(saved.tag || "*"));`,
    `    el = pool.find((c) => {`,
    `      if (!c) return false;`,
    `      if (saved.role && (c.getAttribute?.("role") || "") !== saved.role) return false;`,
    `      if (saved.name && (c.getAttribute?.("name") || "") === saved.name) return true;`,
    `      if (!wantLabel) return true;`,
    `      const got = (saved.sensitive || isSens(c))`,
    `        ? norm(c.getAttribute?.("aria-label") || c.getAttribute?.("placeholder") || c.getAttribute?.("name"))`,
    `        : norm(c.getAttribute?.("aria-label") || c.innerText || c.textContent || c.getAttribute?.("placeholder") || c.getAttribute?.("name"));`,
    `      return got === wantLabel || got.includes(wantLabel);`,
    `    }) || null;`,
    `    if (el) {`,
    `      usedFallbackLocator = true;`,
    `      if (typeof el.setAttribute === "function") el.setAttribute("data-jeito-ref", cfg.attrId);`,
    `    }`,
    `  }`,
    `  if (!el) return { found: false, usedFallbackLocator: false, sensitive: false };`,
    `  if (typeof el.scrollIntoView === "function") try { el.scrollIntoView({ block: "center", inline: "center" }); } catch {}`,
    `  const sensitive = Boolean(cfg.savedRef?.sensitive || isSens(el));`,
    `  return { found: true, usedFallbackLocator, sensitive, tag: String(el.tagName || "").toLowerCase() };`,
    `}, __ACT_CFG__);`,
    `if (!__located?.found) {`,
    `  return { ok: false, error: "Element " + __ACT_CFG__.ref + " not found in DOM or fallback locator", usedFallbackLocator: false, url: __beforeState?.url || "", changedTextSummary: "" };`,
    `}`,
    `let __actedViaPlaywright = false;`,
    `if (__ACT_CFG__.actionKind === "click" && typeof page.click === "function") {`,
    `  try { await page.click(__sel); __actedViaPlaywright = true; } catch {}`,
    `} else if (__ACT_CFG__.actionKind === "fill" && typeof page.fill === "function") {`,
    `  try { await page.fill(__sel, String(__ACT_CFG__.actionValue ?? "")); __actedViaPlaywright = true; } catch {}`,
    `} else if (__ACT_CFG__.actionKind === "select" && typeof page.selectOption === "function") {`,
    `  try { await page.selectOption(__sel, __ACT_CFG__.actionValue); __actedViaPlaywright = true; } catch {}`,
    `} else if (__ACT_CFG__.actionKind === "hover" && typeof page.hover === "function") {`,
    `  try { await page.hover(__sel); __actedViaPlaywright = true; } catch {}`,
    `} else if (__ACT_CFG__.actionKind === "focus" && typeof page.focus === "function") {`,
    `  try { await page.focus(__sel); __actedViaPlaywright = true; } catch {}`,
    `}`,
    `if (!__actedViaPlaywright) {`,
    `  await page.evaluate(({ sel, attrId, kind, val, savedRef }) => {`,
    `    let el = document.querySelector(sel);`,
    `    if (!el && savedRef) {`,
    `      const SENS_RE = ${EGO_SENSITIVE_FIELD_RE_SRC};`,
    `      const isSens = (c) => {`,
    `        if (!c) return false;`,
    `        const t = String(c.getAttribute?.("type") || c.type || "").toLowerCase();`,
    `        if (t === "password") return true;`,
    `        const p = [c.getAttribute?.("name"), c.id, c.getAttribute?.("autocomplete"), c.getAttribute?.("aria-label"), c.getAttribute?.("placeholder"), c.getAttribute?.("data-testid")].filter(Boolean).join(" ");`,
    `        return SENS_RE.test(p);`,
    `      };`,
    `      const norm = (s) => String(s || "").replace(/\\s+/g, " ").trim().toLowerCase();`,
    `      const wantLabel = norm(savedRef.label || (savedRef.sensitive ? "" : savedRef.text) || savedRef.placeholder || savedRef.name);`,
    `      const pool = Array.from(document.querySelectorAll(savedRef.tag || "*"));`,
    `      el = pool.find((c) => {`,
    `        if (!c) return false;`,
    `        if (savedRef.role && (c.getAttribute?.("role") || "") !== savedRef.role) return false;`,
    `        if (savedRef.name && (c.getAttribute?.("name") || "") === savedRef.name) return true;`,
    `        if (!wantLabel) return true;`,
    `        const got = (savedRef.sensitive || isSens(c))`,
    `          ? norm(c.getAttribute?.("aria-label") || c.getAttribute?.("placeholder") || c.getAttribute?.("name"))`,
    `          : norm(c.getAttribute?.("aria-label") || c.innerText || c.textContent || c.getAttribute?.("placeholder") || c.getAttribute?.("name"));`,
    `        return got === wantLabel || got.includes(wantLabel);`,
    `      }) || null;`,
    `      if (el && typeof el.setAttribute === "function") el.setAttribute("data-jeito-ref", attrId);`,
    `    }`,
    `    if (!el) throw new Error("Element vanished before DOM dispatch");`,
    `    if (kind === "click") {`,
    `      if (typeof el.click === "function") el.click();`,
    `      else el.dispatchEvent?.(new Event("click", { bubbles: true }));`,
    `    } else if (kind === "fill") {`,
    `      el.focus?.();`,
    `      const strVal = String(val ?? "");`,
    `      const isCe = Boolean(el.isContentEditable === true || el.getAttribute?.("contenteditable") === "" || String(el.getAttribute?.("contenteditable") || "").toLowerCase() === "true");`,
    `      if (isCe && el.tagName !== "INPUT" && el.tagName !== "TEXTAREA") {`,
    `        el.textContent = strVal;`,
    `      } else {`,
    `        const proto = el.tagName === "TEXTAREA" ? (typeof HTMLTextAreaElement !== "undefined" ? HTMLTextAreaElement.prototype : null) : (typeof HTMLInputElement !== "undefined" ? HTMLInputElement.prototype : null);`,
    `        const setter = proto ? Object.getOwnPropertyDescriptor(proto, "value")?.set : null;`,
    `        if (setter) setter.call(el, strVal); else el.value = strVal;`,
    `      }`,
    `      el.dispatchEvent?.(new Event("input", { bubbles: true }));`,
    `      el.dispatchEvent?.(new Event("change", { bubbles: true }));`,
    `    } else if (kind === "select") {`,
    `      const vals = Array.isArray(val) ? val.map(String) : [String(val ?? "")];`,
    `      if (el.options && typeof el.options.length === "number") {`,
    `        for (const opt of Array.from(el.options)) {`,
    `          opt.selected = vals.includes(String(opt.value)) || vals.includes(String(opt.textContent || "").trim());`,
    `        }`,
    `      }`,
    `      el.value = vals[0] ?? "";`,
    `      el.dispatchEvent?.(new Event("input", { bubbles: true }));`,
    `      el.dispatchEvent?.(new Event("change", { bubbles: true }));`,
    `    } else if (kind === "hover") {`,
    `      el.dispatchEvent?.(new Event("mouseover", { bubbles: true }));`,
    `      el.dispatchEvent?.(new Event("mouseenter", { bubbles: false }));`,
    `    } else if (kind === "focus") {`,
    `      el.focus?.();`,
    `      el.dispatchEvent?.(new Event("focus", { bubbles: false }));`,
    `    }`,
    `  }, { sel: __sel, attrId: __ACT_CFG__.attrId, kind: __ACT_CFG__.actionKind, val: __ACT_CFG__.actionValue, savedRef: __ACT_CFG__.savedRef });`,
    `}`,
    `const __afterState = await page.evaluate(({ sel, sensitive, kind }) => {`,
    `  const SENS_RE = ${EGO_SENSITIVE_FIELD_RE_SRC};`,
    `  const isSens = (c) => {`,
    `    if (!c) return false;`,
    `    const t = String(c.getAttribute?.("type") || c.type || "").toLowerCase();`,
    `    if (t === "password") return true;`,
    `    const p = [c.getAttribute?.("name"), c.id, c.getAttribute?.("autocomplete"), c.getAttribute?.("aria-label"), c.getAttribute?.("placeholder"), c.getAttribute?.("data-testid")].filter(Boolean).join(" ");`,
    `    return SENS_RE.test(p);`,
    `  };`,
    `  const el = document.querySelector(sel);`,
    `  const isCe = Boolean(el && (el.isContentEditable === true || el.getAttribute?.("contenteditable") === "" || String(el.getAttribute?.("contenteditable") || "").toLowerCase() === "true"));`,
    `  const curVal = el && (el.value !== undefined || isCe) ? (sensitive ? "[REDACTED]" : String(el.value ?? el.textContent ?? "").slice(0, 80)) : undefined;`,
    `  const sensitiveSnippets = new Set();`,
    `  if (typeof document.querySelectorAll === "function") {`,
    `    for (const c of Array.from(document.querySelectorAll("textarea, [contenteditable]"))) {`,
    `      if (!isSens(c)) continue;`,
    `      for (const s of [c.value, c.innerText, c.textContent]) {`,
    `        if (typeof s === "string" && s.trim()) {`,
    `          for (const line of s.split(/\\r?\\n/)) { const tr = line.trim(); if (tr) sensitiveSnippets.add(tr); }`,
    `        }`,
    `      }`,
    `    }`,
    `  }`,
    `  return {`,
    `    url: typeof window.location?.href === "string" ? window.location.href : "",`,
    `    title: typeof document.title === "string" ? document.title : "",`,
    `    text: String(document.body?.innerText || document.body?.textContent || "").split(/\\r?\\n/).map((l) => l.trim()).filter((l) => Boolean(l) && !sensitiveSnippets.has(l)).slice(0, 200),`,
    `    curVal,`,
    `    sensitive,`,
    `    kind,`,
    `  };`,
    `}, { sel: __sel, sensitive: Boolean(__located.sensitive), kind: __ACT_CFG__.actionKind });`,
    `const __beforeSet = new Set(__beforeState?.text || []);`,
    `const __afterSet = new Set(__afterState?.text || []);`,
    `const __filledSecret = Boolean(__afterState?.sensitive && __ACT_CFG__.actionKind === "fill" && typeof __ACT_CFG__.actionValue === "string" && __ACT_CFG__.actionValue.length > 0) ? __ACT_CFG__.actionValue : null;`,
    `const __hideSecret = (l) => !(__filledSecret && l.includes(__filledSecret));`,
    `const __added = (__afterState?.text || []).filter((l) => !__beforeSet.has(l) && __hideSecret(l)).slice(0, 6);`,
    `const __removed = (__beforeState?.text || []).filter((l) => !__afterSet.has(l) && __hideSecret(l)).slice(0, 4);`,
    `const __summaryParts = [];`,
    `if (__beforeState?.url !== __afterState?.url) __summaryParts.push("navigated: " + __afterState.url);`,
    `if (__added.length) __summaryParts.push("+ " + __added.join(" | "));`,
    `if (__removed.length) __summaryParts.push("- " + __removed.join(" | "));`,
    `if ((__ACT_CFG__.actionKind === "fill" || __ACT_CFG__.actionKind === "select") && __afterState?.curVal !== undefined) {`,
    `  __summaryParts.push(__afterState.sensitive ? "value=[REDACTED]" : "value=" + JSON.stringify(__afterState.curVal));`,
    `}`,
    `return {`,
    `  ok: true,`,
    `  sensitive: Boolean(__afterState?.sensitive),`,
    `  usedFallbackLocator: Boolean(__located.usedFallbackLocator),`,
    `  url: __afterState?.url || "",`,
    `  title: __afterState?.title || "",`,
    `  changedTextSummary: __summaryParts.join("; ").slice(0, 400) || "no visible text change",`,
    `};`,
  ].join("\n");
}

export async function runEgoAct(
  refInput: string,
  actionInput: EgoActAction,
  opts: EgoRunOptions,
  sharedStore: CodemodeSharedStore,
  signal?: AbortSignal,
): Promise<EgoActResult> {
  const saved = getEgoState(sharedStore);
  const normRef = normalizeEgoRef(refInput);
  if (!normRef) {
    return {
      ok: false,
      spaceId: saved.spaceId ?? null,
      pageLabel: saved.pageLabel ?? null,
      output: "",
      exitCode: null,
      ref: String(refInput ?? ""),
      action: typeof actionInput === "string" ? actionInput : JSON.stringify(actionInput ?? ""),
      usedFallbackLocator: false,
      changedTextSummary: "",
      error: `Invalid ego ref '${String(refInput ?? "")}' (expected '@e1'..'eN')`,
    };
  }
  const normAct = normalizeEgoActAction(actionInput);
  if (!normAct) {
    return {
      ok: false,
      spaceId: saved.spaceId ?? null,
      pageLabel: saved.pageLabel ?? null,
      output: "",
      exitCode: null,
      ref: normRef.ref,
      action: String(actionInput ?? ""),
      usedFallbackLocator: false,
      changedTextSummary: "",
      error: `Unsupported ego.act action (expected 'click' | 'hover' | 'focus' | { fill } | { select })`,
    };
  }

  const savedRef = getSavedTabRefs(saved, opts.page)?.[normRef.ref];
  const jsBody = buildEgoActScript({
    ref: normRef.ref,
    attrId: normRef.attrId,
    actionKind: normAct.kind,
    actionValue: normAct.value,
    savedRef,
  });
  const base = await runEgoBrowser(jsBody, opts, sharedStore, signal);
  const rawVal = base.value && typeof base.value === "object" && !Array.isArray(base.value)
    ? (base.value as Record<string, unknown>)
    : {};
  const actOk = Boolean(base.ok && rawVal.ok !== false);
  const isSensitiveFill = Boolean((savedRef?.sensitive || rawVal.sensitive) && normAct.kind === "fill" && typeof normAct.value === "string" && normAct.value.length > 0);
  const scrubFillSecret = (s: string): string => {
    const red = redactSecretsText(s);
    return isSensitiveFill ? red.split(normAct.value as string).join("[REDACTED]") : red;
  };
  const errMsg = !actOk
    ? scrubFillSecret(String(rawVal.error || base.error || "ego.act failed"))
    : undefined;
  const url = typeof rawVal.url === "string" ? scrubFillSecret(rawVal.url) : undefined;
  const title = typeof rawVal.title === "string" ? scrubFillSecret(rawVal.title) : undefined;
  const changedTextSummary = scrubFillSecret(typeof rawVal.changedTextSummary === "string" ? rawVal.changedTextSummary : "");

  const scrubbedPageErrors = base.pageErrors?.map((e) => ({
    ...e,
    message: scrubFillSecret(e.message),
    ...(e.source ? { source: scrubFillSecret(e.source) } : {}),
    ...(e.url ? { url: scrubFillSecret(e.url) } : {}),
  }));
  return {
    ...base,
    ok: actOk,
    output: scrubFillSecret(base.output),
    ...(base.stderr ? { stderr: scrubFillSecret(base.stderr) } : {}),
    ...(errMsg ? { error: errMsg } : {}),
    ...(base.value !== undefined ? { value: redactSecretsValue(base.value) } : {}),
    ...(scrubbedPageErrors ? { pageErrors: scrubbedPageErrors } : {}),
    ...(base.text ? { text: scrubFillSecret(base.text) } : {}),
    ref: normRef.ref,
    action: normAct.kind,
    usedFallbackLocator: Boolean(rawVal.usedFallbackLocator),
    ...(url ? { url } : {}),
    ...(title ? { title } : {}),
    changedTextSummary,
  };
}

// ============================================================================
// 4. Pre/Post Visual, CSS-Token & Interactive-Control Regression Lock (ego.baselineLock)
// ============================================================================

export type EgoBaselineLockMode = "capture" | "verify";

export interface EgoBaselineScreenshot {
  viewport: string;
  width: number;
  height: number;
  path: string;
}

export interface EgoBaselineLockOptions extends EgoRunOptions {
  url?: string;
  mode?: EgoBaselineLockMode;
  baselineId?: string;
  keySelector?: string;
  viewport?: EgoViewportSpec;
  viewports?: Array<number | { name?: string; width: number; height?: number; mobile?: boolean }>;
  viewportWidth?: number;
  viewportHeight?: number;
}

export interface EgoBaselineControl {
  tag: string;
  role?: string;
  type?: string;
  label: string;
  name?: string;
  href?: string;
  sensitive?: boolean;
}

export interface EgoBaselineSnapshot {
  baselineId: string;
  url: string;
  keySelector?: string;
  capturedAt: string;
  tokens: Record<string, string>;
  surfaceRadii: Record<string, string>;
  controls: EgoBaselineControl[];
  controlsCount: number;
  layoutCollisions?: EgoLayoutCollision[];
  pageErrors: EgoPageError[];
  screenshotPath?: string;
  screenshots?: EgoBaselineScreenshot[];
}

export type EgoBaselineRegressionCode =
  | "CSS_TOKEN_COLLAPSE"
  | "INTERACTIVE_CONTROL_DROPPED"
  | "NEW_PAGE_ERROR"
  | "LAYOUT_COLLISION";

export interface EgoBaselineRegression {
  code: EgoBaselineRegressionCode;
  message: string;
  key?: string;
  before?: string;
  after?: string;
}

export interface EgoBaselineLockResult extends EgoRunResult {
  mode: EgoBaselineLockMode;
  baselineId: string;
  baselinePath?: string;
  url?: string;
  tokens: Record<string, string>;
  surfaceRadii: Record<string, string>;
  controlsCount: number;
  controls: EgoBaselineControl[];
  layoutCollisions?: EgoLayoutCollision[];
  collisionCount?: number;
  pageErrorCount: number;
  screenshots?: EgoBaselineScreenshot[];
  passed?: boolean;
  regressions?: EgoBaselineRegression[];
  summary?: string;
}
const EGO_BASELINE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function resolveEgoBaselinesDir(): string {
  const dir = process.platform === "win32"
    ? join(tmpdir(), "jeito-ui-baselines")
    : "/tmp/jeito-ui-baselines";
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function isCollapsedCssValue(val: string): boolean {
  const v = val.trim().toLowerCase();
  if (!v) return true;
  if (v === "none" || v === "initial" || v === "unset" || v === "transparent") return true;
  // Zero length / radius / spacing values (0, 0px, 0rem, 0em, 0%, 0px 0px 0px 0px)
  if (/^(?:0(?:\.0+)?(?:px|rem|em|%|vw|vh|ch|ex|pt)?\s*)+$/.test(v)) return true;
  return false;
}

function controlSignature(c: EgoBaselineControl): string {
  const normLabel = c.label.replace(/\s+/g, " ").trim().toLowerCase();
  const normName = (c.name ?? "").trim().toLowerCase();
  const normTag = c.tag.toLowerCase();
  const normRole = (c.role ?? "").toLowerCase();
  return `${normTag}|${normRole}|${normName || normLabel}`;
}

export function buildEgoBaselineLockScript(options: {
  url?: string;
  keySelector?: string;
  viewportWidth?: number;
  viewportHeight?: number;
  viewportMobile?: boolean;
  probeTokenNames?: string[];
  captureShots?: Array<{ viewport: { width: number; height: number; mobile?: boolean } | null; path: string }>;
}): string {
  const cfg = JSON.stringify({
    url: typeof options.url === "string" && options.url.trim() ? options.url.trim() : null,
    keySelector: typeof options.keySelector === "string" && options.keySelector.trim() ? options.keySelector.trim() : null,
    viewportWidth: typeof options.viewportWidth === "number" && Number.isFinite(options.viewportWidth) && options.viewportWidth > 0
      ? Math.floor(options.viewportWidth) : null,
    viewportHeight: typeof options.viewportHeight === "number" && Number.isFinite(options.viewportHeight) && options.viewportHeight > 0
      ? Math.floor(options.viewportHeight) : null,
    viewportMobile: typeof options.viewportMobile === "boolean" ? options.viewportMobile : null,
    probeTokenNames: Array.isArray(options.probeTokenNames) ? options.probeTokenNames.slice(0, 200) : [],
    captureShots: Array.isArray(options.captureShots) ? options.captureShots : [],
  });

  return [
    `const __BL_CFG__ = ${cfg};`,
    `if (!page || typeof page.evaluate !== "function") {`,
    `  throw new Error("ego.baselineLock() requires an active browser page");`,
    `}`,
    EGO_VIEWPORT_MEDIA_HELPERS_JS,
    `if (__BL_CFG__.viewportWidth || __BL_CFG__.viewportHeight) {`,
    `  const cur = typeof page.viewportSize === "function" ? page.viewportSize() : null;`,
    `  const vw = __BL_CFG__.viewportWidth || (cur && cur.width) || 1280;`,
    `  const vh = __BL_CFG__.viewportHeight || (cur && cur.height) || 800;`,
    `  await __egoSetViewport(page, vw, vh, __BL_CFG__.viewportMobile);`,
    `}`,
    `if (__BL_CFG__.url && typeof page.goto === "function") {`,
    `  try { await page.goto(__BL_CFG__.url, { waitUntil: "domcontentloaded" }); }`,
    `  catch { await page.goto(__BL_CFG__.url); }`,
    `  if (__BL_CFG__.viewportWidth || __BL_CFG__.viewportHeight) {`,
    `    const cur = typeof page.viewportSize === "function" ? page.viewportSize() : null;`,
    `    const vw = __BL_CFG__.viewportWidth || (cur && cur.width) || 1280;`,
    `    const vh = __BL_CFG__.viewportHeight || (cur && cur.height) || 800;`,
    `    await __egoSetViewport(page, vw, vh, __BL_CFG__.viewportMobile);`,
    `  }`,
    `}`,
    `await page.evaluate(() => new Promise((r) => (typeof requestAnimationFrame === "function" ? requestAnimationFrame(() => r()) : setTimeout(r, 16))));`,
    `const __blSnap = await page.evaluate((cfg) => {`,
    EGO_FRAMEWORK_SOURCE_HELPERS_JS,
    EGO_IS_SENSITIVE_HELPER_JS,
    EGO_LAYOUT_COLLISIONS_HELPER_JS,
    `  const tokenNames = new Set(Array.isArray(cfg.probeTokenNames) ? cfg.probeTokenNames : []);`,
    `  const collectStyleProps = (styleDecl) => {`,
    `    if (!styleDecl) return;`,
    `    for (let i = 0; i < styleDecl.length; i++) {`,
    `      const prop = styleDecl[i];`,
    `      if (typeof prop === "string" && prop.startsWith("--")) tokenNames.add(prop);`,
    `    }`,
    `  };`,
    `  const walkRules = (rules) => {`,
    `    if (!rules) return;`,
    `    for (const rule of Array.from(rules)) {`,
    `      if (!rule) continue;`,
    `      if (rule.style) collectStyleProps(rule.style);`,
    `      if (rule.cssRules) walkRules(rule.cssRules);`,
    `    }`,
    `  };`,
    `  try {`,
    `    for (const sheet of Array.from(document.styleSheets || [])) {`,
    `      try { walkRules(sheet.cssRules); } catch {}`,
    `    }`,
    `  } catch {}`,
    `  collectStyleProps(document.documentElement && document.documentElement.style);`,
    `  collectStyleProps(document.body && document.body.style);`,
    `  const rootStyle = typeof window.getComputedStyle === "function" && document.documentElement ? window.getComputedStyle(document.documentElement) : null;`,
    `  const bodyStyle = typeof window.getComputedStyle === "function" && document.body ? window.getComputedStyle(document.body) : null;`,
    `  const tokens = {};`,
    `  for (const name of Array.from(tokenNames).sort().slice(0, 200)) {`,
    `    const vRoot = rootStyle ? String(rootStyle.getPropertyValue(name) || "").trim() : "";`,
    `    const vBody = !vRoot && bodyStyle ? String(bodyStyle.getPropertyValue(name) || "").trim() : "";`,
    `    tokens[name] = vRoot || vBody || "";`,
    `  }`,
    ``,
    `  const root = cfg.keySelector ? document.querySelector(cfg.keySelector) : document;`,
    `  const surfaceRadii = {};`,
    `  if (root && typeof root.querySelectorAll === "function") {`,
    `    const surfSel = cfg.keySelector ? cfg.keySelector + ', button, [role="button"], [class*="card"], [class*="panel"], [data-card], [data-panel]' : 'button, [role="button"], [class*="card"], [class*="panel"], [data-card], [data-panel]';`,
    `    const surfEls = Array.from(root.querySelectorAll(surfSel));`,
    `    if (cfg.keySelector && root !== document && !surfEls.includes(root)) surfEls.unshift(root);`,
    `    let surfCount = 0;`,
    `    for (const el of surfEls) {`,
    `      if (surfCount >= 24) break;`,
    `      if (!el || typeof window.getComputedStyle !== "function") continue;`,
    `      const st = window.getComputedStyle(el);`,
    `      if (st.display === "none" || st.visibility === "hidden") continue;`,
    `      const tag = String(el.tagName || "div").toLowerCase();`,
    `      const keyId = el.id ? "#" + el.id : (el.getAttribute?.("data-testid") ? '[data-testid="' + el.getAttribute("data-testid") + '"]' : (typeof el.className === "string" && el.className.trim() ? tag + "." + el.className.trim().split(/\\s+/).slice(0, 2).join(".") : tag + "#" + surfCount));`,
    `      if (!(keyId in surfaceRadii)) {`,
    `        surfaceRadii[keyId] = String(st.borderRadius || "").trim();`,
    `        surfCount++;`,
    `      }`,
    `    }`,
    `  }`,
    ``,
    `  const controls = [];`,
    `  if (root && typeof root.querySelectorAll === "function") {`,
    `    const ctrlEls = Array.from(root.querySelectorAll('button, a[href], input, select, textarea, [role="tab"], [role="button"]'));`,
    `    const seen = new Set();`,
    `    for (const el of ctrlEls) {`,
    `      if (controls.length >= 200) break;`,
    `      if (!el || seen.has(el)) continue;`,
    `      seen.add(el);`,
    `      const st = typeof window.getComputedStyle === "function" ? window.getComputedStyle(el) : null;`,
    `      if (st && (st.display === "none" || st.visibility === "hidden")) continue;`,
    `      const tag = String(el.tagName || "div").toLowerCase();`,
    `      const role = el.getAttribute?.("role") || undefined;`,
    `      const inputType = tag === "input" ? String(el.getAttribute?.("type") || el.type || "text").toLowerCase() : undefined;`,
    `      if (inputType === "hidden") continue;`,
    `      const sensitive = isSensitiveEl(el, inputType);`,
    `      const ariaLabel = String(el.getAttribute?.("aria-label") || "").replace(/\\s+/g, " ").trim();`,
    `      const placeholder = String(el.getAttribute?.("placeholder") || "").replace(/\\s+/g, " ").trim();`,
    `      const nameAttr = String(el.getAttribute?.("name") || "").trim();`,
    `      const rawText = sensitive ? "" : String(el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 80);`,
    `      const label = (sensitive ? (ariaLabel || placeholder || nameAttr || "[REDACTED]") : (ariaLabel || rawText || placeholder || nameAttr || el.id || tag)).slice(0, 80);`,
    `      const href = tag === "a" ? String(el.getAttribute?.("href") || "").slice(0, 120) : undefined;`,
    `      controls.push({`,
    `        tag,`,
    `        ...(role ? { role } : {}),`,
    `        ...(inputType ? { type: inputType } : {}),`,
    `        label,`,
    `        ...(nameAttr ? { name: nameAttr } : {}),`,
    `        ...(href ? { href } : {}),`,
    `        ...(sensitive ? { sensitive: true } : {}),`,
    `      });`,
    `    }`,
    `  }`,
    ``,
    `  const layoutCollisions = collectLayoutCollisions(root, null, resolveFrameworkSource);`,
    `  return {`,
    `    url: typeof window.location?.href === "string" ? window.location.href : cfg.url,`,
    `    tokens,`,
    `    surfaceRadii,`,
    `    controls,`,
    `    controlsCount: controls.length,`,
    `    layoutCollisions,`,
    `    collisionCount: layoutCollisions.length,`,
    `  };`,
    `}, __BL_CFG__);`,
    `const __blShots = [];`,
    `if (typeof page.screenshot === "function" && Array.isArray(__BL_CFG__.captureShots) && __BL_CFG__.captureShots.length > 0) {`,
    `  for (const shot of __BL_CFG__.captureShots) {`,
    `    try {`,
    `      if (shot.viewport && shot.viewport.width > 0) {`,
    `        await __egoSetViewport(page, shot.viewport.width, shot.viewport.height, shot.viewport.mobile);`,
    `      }`,
    `      await __egoSetEmulatedMedia(page, { reducedMotion: "reduce" });`,
    `      const vp = await page.evaluate(() => ({ width: Number(window.innerWidth || document.documentElement?.clientWidth || 0), height: Number(window.innerHeight || document.documentElement?.clientHeight || 0) }));`,
    `      const sRes = await page.screenshot({ path: shot.path });`,
    `      const actualPath = (typeof sRes === "string" && sRes) ? sRes : shot.path;`,
    `      const w = (shot.viewport && shot.viewport.width) || (vp && vp.width) || 0;`,
    `      const h = (shot.viewport && shot.viewport.height) || (vp && vp.height) || 0;`,
    `      __blShots.push({ viewport: w > 0 && h > 0 ? (w + "x" + h) : "default", width: w, height: h, path: actualPath });`,
    `    } catch {}`,
    `  }`,
    `}`,
    `return { ...__blSnap, screenshots: __blShots };`,
  ].join("\n");
}

export async function runEgoBaselineLock(
  urlOrOpts: string | EgoBaselineLockOptions,
  maybeOpts: EgoBaselineLockOptions | undefined,
  sharedStore: CodemodeSharedStore,
  signal?: AbortSignal,
): Promise<EgoBaselineLockResult> {
  const opts: EgoBaselineLockOptions = typeof urlOrOpts === "string"
    ? { ...(maybeOpts ?? {}), url: urlOrOpts }
    : { ...(urlOrOpts ?? {}), ...(maybeOpts ?? {}) };
  const targetUrl = typeof opts.url === "string" && opts.url.trim() ? opts.url.trim() : undefined;
  const baselinesDir = resolveEgoBaselinesDir();

  let baselineId = typeof opts.baselineId === "string" && opts.baselineId.trim()
    ? opts.baselineId.trim()
    : "";
  const explicitMode = typeof opts.mode === "string" ? opts.mode.trim().toLowerCase() : "";
  const inferredVerify =
    !explicitMode
    && Boolean(baselineId)
    && EGO_BASELINE_ID_RE.test(baselineId)
    && existsSync(join(baselinesDir, `${baselineId}.json`));
  const mode: EgoBaselineLockMode =
    explicitMode === "verify" || explicitMode === "compare" || inferredVerify
      ? "verify"
      : "capture";
  if (baselineId && !EGO_BASELINE_ID_RE.test(baselineId)) {
    return {
      ok: false,
      mode,
      baselineId,
      spaceId: getEgoState(sharedStore).spaceId ?? null,
      pageLabel: getEgoState(sharedStore).pageLabel ?? null,
      output: "",
      exitCode: null,
      tokens: {},
      surfaceRadii: {},
      controlsCount: 0,
      controls: [],
      pageErrorCount: 0,
      error: `Invalid baselineId '${baselineId}' (expected 1..64 chars of A-Za-z0-9_-)`,
    };
  }

  let priorBaseline: EgoBaselineSnapshot | undefined;
  if (mode === "verify") {
    if (!baselineId) {
      return {
        ok: false,
        mode,
        baselineId: "",
        spaceId: getEgoState(sharedStore).spaceId ?? null,
        pageLabel: getEgoState(sharedStore).pageLabel ?? null,
        output: "",
        exitCode: null,
        tokens: {},
        surfaceRadii: {},
        controlsCount: 0,
        controls: [],
        pageErrorCount: 0,
        error: "ego.baselineLock(..., { mode: 'verify' }) requires baselineId",
      };
    }
    const priorPath = join(baselinesDir, `${baselineId}.json`);
    if (!existsSync(priorPath)) {
      return {
        ok: false,
        mode,
        baselineId,
        baselinePath: priorPath,
        spaceId: getEgoState(sharedStore).spaceId ?? null,
        pageLabel: getEgoState(sharedStore).pageLabel ?? null,
        output: "",
        exitCode: null,
        tokens: {},
        surfaceRadii: {},
        controlsCount: 0,
        controls: [],
        pageErrorCount: 0,
        error: `Baseline '${baselineId}' not found at ${priorPath}`,
      };
    }
    try {
      priorBaseline = JSON.parse(readFileSync(priorPath, "utf8")) as EgoBaselineSnapshot;
    } catch (err) {
      return {
        ok: false,
        mode,
        baselineId,
        baselinePath: priorPath,
        spaceId: getEgoState(sharedStore).spaceId ?? null,
        pageLabel: getEgoState(sharedStore).pageLabel ?? null,
        output: "",
        exitCode: null,
        tokens: {},
        surfaceRadii: {},
        controlsCount: 0,
        controls: [],
        pageErrorCount: 0,
        error: `Failed to read baseline '${baselineId}': ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  } else if (!baselineId) {
    baselineId = createHash("sha256")
      .update(`${targetUrl ?? ""}|${opts.keySelector ?? ""}|${Date.now()}|${randomUUID()}`)
      .digest("hex")
      .slice(0, 12);
  }

  const baselinePath = join(baselinesDir, `${baselineId}.json`);
  const effectiveUrl = targetUrl ?? priorBaseline?.url;
  const effectiveKeySelector = opts.keySelector ?? priorBaseline?.keySelector;
  const probeTokenNames = priorBaseline ? Object.keys(priorBaseline.tokens ?? {}) : [];

  const vpExtracted = extractViewportOpts(opts);
  const baselineVps = normalizeDiffViewports(opts);
  const primaryVp = baselineVps[0];
  const captureShots = mode === "capture"
    ? baselineVps.map((vp, idx) => ({
        viewport: vp,
        path: join(baselinesDir, `${baselineId}-${vp ? `${vp.width}x${vp.height}` : `default${idx > 0 ? `-${idx}` : ""}`}.png`),
      }))
    : [];
  const jsBody = buildEgoBaselineLockScript({
    url: effectiveUrl,
    keySelector: effectiveKeySelector,
    viewportWidth: vpExtracted.viewportWidth ?? primaryVp?.width,
    viewportHeight: vpExtracted.viewportHeight ?? primaryVp?.height,
    viewportMobile: vpExtracted.viewportMobile ?? primaryVp?.mobile,
    probeTokenNames,
    captureShots,
  });
  const base = await runEgoBrowser(jsBody, opts, sharedStore, signal);
  const rawVal = base.value && typeof base.value === "object" && !Array.isArray(base.value)
    ? (base.value as Record<string, unknown>)
    : {};
  const rawTokens = rawVal.tokens && typeof rawVal.tokens === "object" && !Array.isArray(rawVal.tokens)
    ? (rawVal.tokens as Record<string, unknown>)
    : {};
  const tokens: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawTokens)) {
    tokens[k] = redactSecretsText(String(v ?? "").trim());
  }
  const rawRadii = rawVal.surfaceRadii && typeof rawVal.surfaceRadii === "object" && !Array.isArray(rawVal.surfaceRadii)
    ? (rawVal.surfaceRadii as Record<string, unknown>)
    : {};
  const surfaceRadii: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawRadii)) {
    surfaceRadii[k] = redactSecretsText(String(v ?? "").trim());
  }
  const controls = redactSecretsValue(Array.isArray(rawVal.controls) ? (rawVal.controls as EgoBaselineControl[]) : []);
  const layoutCollisions = redactSecretsValue(
    Array.isArray(rawVal.layoutCollisions) ? (rawVal.layoutCollisions as EgoLayoutCollision[]) : [],
  );
  const pageErrors = base.pageErrors ?? [];
  const resolvedUrl = typeof rawVal.url === "string" && rawVal.url ? redactSecretsText(rawVal.url) : effectiveUrl;

  if (!base.ok) {
    return {
      ...base,
      mode,
      baselineId,
      baselinePath,
      ...(resolvedUrl ? { url: resolvedUrl } : {}),
      output: redactSecretsText(base.output),
      ...(base.stderr ? { stderr: redactSecretsText(base.stderr) } : {}),
      ...(base.error ? { error: redactSecretsText(base.error) } : {}),
      tokens,
      surfaceRadii,
      controlsCount: controls.length,
      controls,
      layoutCollisions,
      collisionCount: layoutCollisions.length,
      pageErrorCount: pageErrors.length,
      ...(mode === "verify" ? { passed: false, regressions: [] } : {}),
    };
  }

  if (mode === "capture") {
    const rawShots = Array.isArray(rawVal.screenshots) ? (rawVal.screenshots as Array<Record<string, unknown>>) : [];
    const screenshots: EgoBaselineScreenshot[] = [];
    for (const s of rawShots) {
      const p = typeof s?.path === "string" ? s.path : "";
      if (!p || !existsSync(p)) continue;
      try {
        const buf = readFileSync(p);
        if (!isPngBuffer(buf)) continue;
        const w = Math.max(0, Math.floor(Number(s.width) || 0));
        const h = Math.max(0, Math.floor(Number(s.height) || 0));
        const vpLabel = typeof s.viewport === "string" && s.viewport ? s.viewport : (w > 0 && h > 0 ? `${w}x${h}` : "default");
        screenshots.push({ viewport: vpLabel, width: w, height: h, path: p });
      } catch {}
    }
    const primaryShotPath = screenshots[0]?.path ?? base.screenshotPath;
    const snapshotObj: EgoBaselineSnapshot = {
      baselineId,
      url: resolvedUrl ?? "",
      ...(effectiveKeySelector ? { keySelector: effectiveKeySelector } : {}),
      capturedAt: new Date().toISOString(),
      tokens,
      surfaceRadii,
      controls,
      controlsCount: controls.length,
      layoutCollisions,
      pageErrors,
      ...(primaryShotPath ? { screenshotPath: primaryShotPath } : {}),
      ...(screenshots.length > 0 ? { screenshots } : {}),
    };
    writeFileSync(baselinePath, `${JSON.stringify(snapshotObj, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    if (resolvedUrl) {
      const curState = getEgoState(sharedStore);
      sharedStore.set(EGO_STORE_KEY, {
        ...curState,
        baselinesByUrl: {
          ...(curState.baselinesByUrl ?? {}),
          [normalizeBaselineUrlKey(resolvedUrl)]: baselineId,
          ...(effectiveUrl && normalizeBaselineUrlKey(effectiveUrl) !== normalizeBaselineUrlKey(resolvedUrl)
            ? { [normalizeBaselineUrlKey(effectiveUrl)]: baselineId }
            : {}),
        },
        updatedAt: Date.now(),
      });
    }
    const summary = `Captured UI baseline '${baselineId}' (${Object.keys(tokens).length} CSS tokens, ${controls.length} interactive controls, ${layoutCollisions.length} layout collisions, ${pageErrors.length} page errors, ${screenshots.length} PNG screenshot(s))`;
    return {
      ...base,
      ok: true,
      mode: "capture",
      baselineId,
      baselinePath,
      ...(resolvedUrl ? { url: resolvedUrl } : {}),
      ...(primaryShotPath ? { screenshotPath: primaryShotPath } : {}),
      screenshots,
      output: redactSecretsText(base.output),
      ...(base.stderr ? { stderr: redactSecretsText(base.stderr) } : {}),
      tokens,
      surfaceRadii,
      controlsCount: controls.length,
      controls,
      layoutCollisions,
      collisionCount: layoutCollisions.length,
      pageErrors,
      pageErrorCount: pageErrors.length,
      summary,
      text: summary,
    };
  }

  // mode === "verify": deterministic comparison against priorBaseline
  const regressions: EgoBaselineRegression[] = [];

  // 1. [CSS_TOKEN_COLLAPSE] — custom properties & primary surface border-radius
  for (const [tokenName, beforeVal] of Object.entries(priorBaseline!.tokens ?? {})) {
    if (isCollapsedCssValue(beforeVal)) continue;
    const afterVal = tokens[tokenName] ?? "";
    if (isCollapsedCssValue(afterVal)) {
      regressions.push({
        code: "CSS_TOKEN_COLLAPSE",
        key: tokenName,
        before: beforeVal,
        after: afterVal || "(missing)",
        message: `[CSS_TOKEN_COLLAPSE] ${tokenName}: ${JSON.stringify(beforeVal)} -> ${JSON.stringify(afterVal || "")}`,
      });
    }
  }
  for (const [surfKey, beforeRadius] of Object.entries(priorBaseline!.surfaceRadii ?? {})) {
    if (isCollapsedCssValue(beforeRadius)) continue;
    const afterRadius = surfaceRadii[surfKey];
    if (afterRadius !== undefined && isCollapsedCssValue(afterRadius)) {
      regressions.push({
        code: "CSS_TOKEN_COLLAPSE",
        key: `${surfKey}.borderRadius`,
        before: beforeRadius,
        after: afterRadius || "0px",
        message: `[CSS_TOKEN_COLLAPSE] ${surfKey} borderRadius: ${JSON.stringify(beforeRadius)} -> ${JSON.stringify(afterRadius || "0px")}`,
      });
    }
  }

  // 2. [INTERACTIVE_CONTROL_DROPPED] — previously present controls vanished
  const currentCounts = new Map<string, number>();
  for (const c of controls) {
    const sig = controlSignature(c);
    currentCounts.set(sig, (currentCounts.get(sig) ?? 0) + 1);
  }
  const baselineCounts = new Map<string, { count: number; sample: EgoBaselineControl }>();
  for (const c of priorBaseline!.controls ?? []) {
    const sig = controlSignature(c);
    const prev = baselineCounts.get(sig);
    if (prev) prev.count++;
    else baselineCounts.set(sig, { count: 1, sample: c });
  }
  for (const [sig, info] of baselineCounts.entries()) {
    const curCount = currentCounts.get(sig) ?? 0;
    if (curCount < info.count) {
      const desc = `<${info.sample.tag}${info.sample.type ? ` type=${info.sample.type}` : ""}> ${JSON.stringify(info.sample.label)}`;
      regressions.push({
        code: "INTERACTIVE_CONTROL_DROPPED",
        key: desc,
        before: String(info.count),
        after: String(curCount),
        message: `[INTERACTIVE_CONTROL_DROPPED] ${desc} (count ${info.count} -> ${curCount})`,
      });
    }
  }

  // 3. [NEW_PAGE_ERROR] — new runtime/parse/console/network errors
  const priorErrSigs = new Set(
    (priorBaseline!.pageErrors ?? []).map((e) => `${e.kind}|${e.status ?? ""}|${e.message}`),
  );
  const newErrors = pageErrors.filter((e) => !priorErrSigs.has(`${e.kind}|${e.status ?? ""}|${e.message}`));
  if (newErrors.length > 0 || pageErrors.length > (priorBaseline!.pageErrors ?? []).length) {
    const samples = (newErrors.length > 0 ? newErrors : pageErrors).slice(0, 5);
    for (const err of samples) {
      regressions.push({
        code: "NEW_PAGE_ERROR",
        key: err.kind,
        before: String((priorBaseline!.pageErrors ?? []).length),
        after: String(pageErrors.length),
        message: `[NEW_PAGE_ERROR] [${err.kind}] ${err.message}`,
      });
    }
  }

  // 4. [LAYOUT_COLLISION] — new same-layer visual collisions (TEXT_OCCLUDED / CONTROL_COLLISION / PIN_CLUSTER_COLLAPSE / DUPLICATE_FILTER_ROW)
  const collisionSig = (c: EgoLayoutCollision) =>
    `${c.kind}|${c.target ?? ""}|${c.by ?? ""}|${c.a ?? ""}|${c.b ?? ""}|${c.axis ?? ""}|${c.coordPx ?? ""}|${(c.labels ?? []).join(",")}`;
  const priorCollisionSigs = new Set((priorBaseline!.layoutCollisions ?? []).map(collisionSig));
  for (const col of layoutCollisions) {
    const sig = collisionSig(col);
    if (!priorCollisionSigs.has(sig)) {
      const detail = col.kind === "TEXT_OCCLUDED"
        ? `${JSON.stringify(col.target)} occluded by <${col.by}>`
        : col.kind === "CONTROL_OCCLUDED"
          ? `${col.target} covered by ${col.coveredBy ?? col.by} (${col.overlapPx ?? 0}px)`
          : col.kind === "CONTROL_COLLISION"
            ? `${col.a} overlaps ${col.b}`
            : col.kind === "PIN_CLUSTER_COLLAPSE"
              ? `${col.count}/${col.total} pins collapsed on ${col.axis}=${col.coordPx}px`
              : `duplicate filter row (${col.overlap}: ${(col.labels ?? []).join(", ")})`;
      regressions.push({
        code: "LAYOUT_COLLISION",
        key: col.kind,
        after: detail,
        message: `[LAYOUT_COLLISION:${col.kind}] ${detail}${col.source ? ` (${col.source})` : ""}`,
      });
    }
  }

  const passed = regressions.length === 0;
  const summary = passed
    ? `Baseline '${baselineId}' verified clean (0 regressions; ${Object.keys(tokens).length} tokens, ${controls.length} controls, ${layoutCollisions.length} collisions, ${pageErrors.length} page errors)`
    : `Baseline '${baselineId}' REGRESSION (${regressions.length}):\n${regressions.map((r) => `- ${r.message}`).join("\n")}`;

  return {
    ...base,
    ok: passed,
    passed,
    mode: "verify",
    baselineId,
    baselinePath,
    ...(resolvedUrl ? { url: resolvedUrl } : {}),
    output: redactSecretsText(base.output),
    ...(base.stderr ? { stderr: redactSecretsText(base.stderr) } : {}),
    tokens,
    surfaceRadii,
    controlsCount: controls.length,
    controls,
    layoutCollisions,
    collisionCount: layoutCollisions.length,
    pageErrors,
    pageErrorCount: pageErrors.length,
    regressions,
    summary,
    text: summary,
    value: undefined,
  };
}

export const runEgoLockBaseline = runEgoBaselineLock;

// ---------------------------------------------------------------------------
// Wave I1: `ego.compare` / `visual.compare` — Auto-Cropped Visual Co-Design
// & Live App Multi-State Comparison Studio (0% desktop black void)
// ---------------------------------------------------------------------------

export interface EgoCompareLiveState {
  label: string;
  url?: string;
  act?: EgoActionInput;
  action?: EgoActionInput;
  mutateJs?: string;
  selector?: string;
  badge?: string;
  waitMs?: number;
}

export interface EgoCompareCardOption {
  id?: string;
  label: string;
  summary?: string;
  html: string;
  recommended?: boolean;
  pros?: string[];
  cons?: string[];
}

export interface EgoCompareImageInput {
  label?: string;
  path: string;
  badge?: string;
}

export interface EgoCompareOptions extends EgoRunOptions {
  restricted?: boolean;
  // Mode A — Live App Multi-State Strip
  urls?: EgoCompareLiveState[];
  url?: string;
  urlA?: string;
  urlB?: string;
  states?: EgoCompareLiveState[];
  captures?: EgoCompareLiveState[];
  images?: Array<EgoCompareImageInput | string>;
  selector?: string;
  viewport?: EgoViewportSpec;
  viewportWidth?: number;
  viewportHeight?: number;
  maxTileWidth?: number;
  dark?: boolean;

  // Mode B — Auto-Cropped Spatial Decision Cards
  title?: string;
  baselinePreserved?: string;
  baselineNote?: string;
  options?: EgoCompareCardOption[];
  tokensPath?: string;
  tokensCssPath?: string;
  boardWidth?: number;
  margin?: number;

  // Output path
  pngPath?: string;
  outputPath?: string;
}

export interface EgoCompareResult extends EgoRunResult {
  mode: "live" | "cards" | "images";
  pngPath?: string;
  width?: number;
  height?: number;
  rawWidth?: number;
  rawHeight?: number;
  cropRect?: Rect;
  stateCount?: number;
  optionCount?: number;
  text: string;
}

function escapeHtmlText(raw: string): string {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function loadWorkspaceTokensCss(
  tokensPath: string | undefined,
  cwd?: string,
  restricted = false,
): { ok: true; css: string } | { ok: false; error: string } {
  if (!tokensPath || !tokensPath.trim()) return { ok: true, css: "" };
  const baseDir = resolveCanonicalPath(cwd || process.cwd());
  const candidate = isAbsolute(tokensPath.trim())
    ? resolve(tokensPath.trim())
    : resolve(baseDir, tokensPath.trim());
  const canonical = resolveCanonicalPath(candidate);
  if (isSecretWorkspacePath(tokensPath) || isSecretWorkspacePath(canonical) || isDotGitInternalPath(tokensPath) || isDotGitInternalPath(canonical)) {
    return { ok: false, error: `Refused sensitive tokensPath: ${tokensPath}` };
  }
  if (isSensitiveSystemPath(tokensPath) || isSensitiveSystemPath(canonical)) {
    return { ok: false, error: `Refused tokensPath outside workspace (sensitive system path): ${tokensPath}` };
  }
  const rootPrefix = baseDir.endsWith(sep) ? baseDir : `${baseDir}${sep}`;
  if (restricted && canonical !== baseDir && !canonical.startsWith(rootPrefix)) {
    return { ok: false, error: `Refused tokensPath outside workspace: ${tokensPath}` };
  }
  if (extname(canonical).toLowerCase() !== ".css") {
    return { ok: false, error: `tokensPath must be a .css file: ${tokensPath}` };
  }
  if (!existsSync(canonical)) {
    return { ok: false, error: `tokensPath not found: ${tokensPath}` };
  }
  try {
    const raw = readFileSync(canonical, "utf8");
    const bounded = raw.length > 65_536 ? raw.slice(0, 65_536) : raw;
    // Prevent closing the injected <style> tag
    const safe = bounded.replace(/<\/style/gi, "<\\/style");
    return { ok: true, css: safe };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function buildEgoCompareCardsHtml(spec: {
  title: string;
  baselinePreserved?: string;
  options: EgoCompareCardOption[];
  tokensCss?: string;
  boardWidth?: number;
}): string {
  const boardWidth = Math.max(640, Math.min(1280, Math.floor(Number(spec.boardWidth) || (spec.options.length === 2 ? 960 : 1180))));
  const cols = Math.max(2, Math.min(3, spec.options.length));
  const cardsHtml = spec.options.map((opt, idx) => {
    const id = String(opt.id ?? String.fromCharCode(65 + idx)).trim() || String.fromCharCode(65 + idx);
    const isRec = opt.recommended === true;
    const pros = Array.isArray(opt.pros) ? opt.pros.filter(Boolean).slice(0, 3) : [];
    const cons = Array.isArray(opt.cons) ? opt.cons.filter(Boolean).slice(0, 3) : [];
    const metaList = [...pros.map((p) => `<li class="jc-pro">+ ${escapeHtmlText(p)}</li>`), ...cons.map((c) => `<li class="jc-con">− ${escapeHtmlText(c)}</li>`)].join("");
    return [
      `<section class="jc-card${isRec ? " jc-card-rec" : ""}" data-option-id="${escapeHtmlText(id)}">`,
      `  <header class="jc-card-head">`,
      `    <span class="jc-pill">${escapeHtmlText(id)}</span>`,
      `    <h2 class="jc-card-title">${escapeHtmlText(opt.label)}</h2>`,
      isRec ? `    <span class="jc-rec-badge">★ Recommended</span>` : "",
      `  </header>`,
      opt.summary ? `  <p class="jc-summary">${escapeHtmlText(opt.summary)}</p>` : "",
      `  <div class="jc-stage">${String(opt.html ?? "")}</div>`,
      metaList ? `  <ul class="jc-meta">${metaList}</ul>` : "",
      `</section>`,
    ].filter(Boolean).join("\n");
  }).join("\n");

  const baselineBar = spec.baselinePreserved && spec.baselinePreserved.trim()
    ? `<div class="jc-baseline">✅ <strong>Baseline Preserved:</strong> ${escapeHtmlText(spec.baselinePreserved.trim())}</div>`
    : "";

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtmlText(spec.title)}</title>
${spec.tokensCss ? `  <style id="__jeito_tokens__">\n${spec.tokensCss}\n  </style>` : ""}
  <style id="__jeito_board_style__">
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      background: #eef2f7;
      color: #0f172a;
      font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
      font-size: 14px;
      line-height: 1.45;
      -webkit-font-smoothing: antialiased;
    }
    #__jeito_board__ {
      display: inline-block;
      width: ${boardWidth}px;
      max-width: ${boardWidth}px;
      padding: 20px;
      background: #f8fafc;
      color: #0f172a;
      border: 1px solid #cbd5e1;
      border-radius: 14px;
      margin: 16px;
    }
    .jc-header {
      display: flex;
      flex-direction: column;
      gap: 10px;
      margin-bottom: 16px;
    }
    .jc-title {
      margin: 0;
      font-size: 20px;
      font-weight: 700;
      line-height: 1.25;
      color: #0f172a;
      letter-spacing: -0.01em;
    }
    .jc-baseline {
      padding: 8px 12px;
      border-radius: 8px;
      background: #ecfdf5;
      border: 1px solid #a7f3d0;
      color: #065f46;
      font-size: 14px;
      line-height: 1.4;
    }
    .jc-grid {
      display: grid;
      grid-template-columns: repeat(${cols}, minmax(0, 1fr));
      gap: 16px;
      align-items: stretch;
    }
    .jc-card {
      display: flex;
      flex-direction: column;
      gap: 10px;
      background: #ffffff;
      border: 1.5px solid #cbd5e1;
      border-radius: 12px;
      padding: 14px;
      box-shadow: 0 1px 2px rgba(15, 23, 42, 0.05);
    }
    .jc-card-rec {
      border-color: #2563eb;
      box-shadow: 0 0 0 2px rgba(37, 99, 235, 0.14);
    }
    .jc-card-head {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .jc-pill {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 26px;
      height: 26px;
      padding: 0 8px;
      border-radius: 999px;
      background: #0f172a;
      color: #ffffff;
      font-size: 14px;
      font-weight: 700;
    }
    .jc-card-rec .jc-pill {
      background: #2563eb;
    }
    .jc-card-title {
      margin: 0;
      font-size: 16px;
      font-weight: 700;
      color: #0f172a;
      flex: 1;
    }
    .jc-rec-badge {
      display: inline-flex;
      align-items: center;
      padding: 2px 9px;
      border-radius: 999px;
      background: #dbeafe;
      color: #1d4ed8;
      font-size: 13px;
      font-weight: 700;
      white-space: nowrap;
    }
    .jc-summary {
      margin: 0;
      font-size: 14px;
      color: #334155;
      line-height: 1.45;
    }
    .jc-stage {
      flex: 1;
      min-height: 110px;
      padding: 12px;
      border-radius: 10px;
      border: 1px solid #e2e8f0;
      background: #f8fafc;
      font-size: 14px;
      color: #0f172a;
      overflow: hidden;
    }
    .jc-meta {
      list-style: none;
      margin: 0;
      padding: 0;
      display: flex;
      flex-direction: column;
      gap: 4px;
      font-size: 14px;
    }
    .jc-pro { color: #047857; }
    .jc-con { color: #b45309; }
  </style>
</head>
<body>
  <div id="__jeito_board__">
    <div class="jc-header">
      <h1 class="jc-title">${escapeHtmlText(spec.title)}</h1>
      ${baselineBar}
    </div>
    <div class="jc-grid">
${cardsHtml}
    </div>
  </div>
</body>
</html>`;
}

function resolveCropScale(
  rawWidth: number,
  rawHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  dpr: number,
): { scaleX: number; scaleY: number } {
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const ratioX = viewportWidth > 0 ? rawWidth / viewportWidth : safeDpr;
  const ratioY = viewportHeight > 0 ? rawHeight / viewportHeight : safeDpr;
  const scaleX = Number.isFinite(ratioX) && ratioX > 0 && Math.abs(ratioX - safeDpr) <= 0.35 ? ratioX : safeDpr;
  const scaleY = Number.isFinite(ratioY) && ratioY > 0 && Math.abs(ratioY - safeDpr) <= 0.35 ? ratioY : safeDpr;
  return { scaleX, scaleY };
}

function cropElementFromPng(
  pngBuf: Buffer,
  rect: Rect | null,
  viewportWidth: number,
  viewportHeight: number,
  dpr: number,
  marginCssPx: number,
): { png: Buffer; width: number; height: number; rawWidth: number; rawHeight: number; cropRect: Rect } {
  const raw = decodePng(pngBuf);
  const { scaleX, scaleY } = resolveCropScale(raw.width, raw.height, viewportWidth, viewportHeight, dpr);
  let targetRect: Rect;
  if (rect && rect.width > 1 && rect.height > 1) {
    const padX = Math.max(0, Math.round(marginCssPx * scaleX));
    const padY = Math.max(0, Math.round(marginCssPx * scaleY));
    const x0 = Math.max(0, Math.floor(rect.x * scaleX) - padX);
    const y0 = Math.max(0, Math.floor(rect.y * scaleY) - padY);
    const x1 = Math.min(raw.width, Math.ceil((rect.x + rect.width) * scaleX) + padX);
    const y1 = Math.min(raw.height, Math.ceil((rect.y + rect.height) * scaleY) + padY);
    targetRect = {
      x: x0,
      y: y0,
      width: Math.max(1, x1 - x0),
      height: Math.max(1, y1 - y0),
    };
  } else if (viewportWidth > 0 && viewportHeight > 0) {
    const vwPx = Math.max(1, Math.min(raw.width, Math.round(viewportWidth * scaleX)));
    const vhPx = Math.max(1, Math.min(raw.height, Math.round(viewportHeight * scaleY)));
    targetRect = { x: 0, y: 0, width: vwPx, height: vhPx };
  } else {
    targetRect = { x: 0, y: 0, width: raw.width, height: raw.height };
  }
  const cropped = cropRgba(raw, targetRect);
  return {
    png: encodePng(cropped),
    width: cropped.width,
    height: cropped.height,
    rawWidth: raw.width,
    rawHeight: raw.height,
    cropRect: targetRect,
  };
}

export function buildEgoCompareLiveScript(options: {
  baseUrl?: string;
  states: EgoCompareLiveState[];
  framePaths: string[];
  sharedSelector?: string;
  viewportWidth?: number;
  viewportHeight?: number;
  viewportMobile?: boolean;
  dark?: boolean;
  savedRefs?: Record<string, EgoSavedRef>;
}): string {
  return [
    EGO_VIEWPORT_MEDIA_HELPERS_JS,
    EGO_ACTION_RUNNER_JS,
    `const __cmpBaseUrl = ${JSON.stringify(options.baseUrl ?? null)};`,
    `const __cmpStates = ${JSON.stringify(options.states)};`,
    `const __cmpPaths = ${JSON.stringify(options.framePaths)};`,
    `const __cmpSharedSel = ${JSON.stringify(options.sharedSelector ?? null)};`,
    `const __cmpVpW = ${JSON.stringify(options.viewportWidth ?? null)};`,
    `const __cmpVpH = ${JSON.stringify(options.viewportHeight ?? null)};`,
    `const __cmpVpMobile = ${JSON.stringify(typeof options.viewportMobile === "boolean" ? options.viewportMobile : null)};`,
    `const __cmpDark = ${JSON.stringify(Boolean(options.dark))};`,
    `const __cmpSavedRefs = ${JSON.stringify(options.savedRefs ?? {})};`,
    `if (!page) throw new Error("ego.compare requires an active page");`,
    `if (__cmpVpW) { await __egoSetViewport(page, __cmpVpW, __cmpVpH || undefined, __cmpVpMobile); }`,
    `if (__cmpDark) { await __egoSetEmulatedMedia(page, { colorScheme: "dark" }); }`,
    `const __waitPaint = async (ms) => {`,
    `  if (typeof page.evaluate === "function") {`,
    `    try { await page.evaluate(() => new Promise((r) => (typeof requestAnimationFrame === "function" ? requestAnimationFrame(() => requestAnimationFrame(r)) : setTimeout(r, 16)))); } catch {}`,
    `  }`,
    `  if (ms > 0) await new Promise((r) => setTimeout(r, ms));`,
    `};`,
    `const __shots = [];`,
    `for (let i = 0; i < __cmpStates.length; i++) {`,
    `  const st = __cmpStates[i];`,
    `  const targetUrl = st.url || (i === 0 ? __cmpBaseUrl : null);`,
    `  if (targetUrl && typeof page.goto === "function") {`,
    `    await page.goto(targetUrl);`,
    `    if (__cmpVpW) { await __egoSetViewport(page, __cmpVpW, __cmpVpH || undefined, __cmpVpMobile); }`,
    `    if (typeof page.evaluate === "function") { try { await page.evaluate(__egoInstallDiagRing); } catch {} }`,
    `  }`,
    `  const act = st.act || st.action || null;`,
    `  if (act) { await __egoRunAction(page, act, __cmpSavedRefs); }`,
    `  if (typeof st.mutateJs === "string" && st.mutateJs.trim() && typeof page.evaluate === "function") {`,
    `    await page.evaluate((code) => { const fn = new Function("return (async () => { " + code + " })()"); return fn(); }, st.mutateJs);`,
    `  }`,
    `  await __waitPaint(Math.min(2000, Math.max(0, Number(st.waitMs) || 0)));`,
    `  const sel = st.selector || __cmpSharedSel || null;`,
    `  const metrics = typeof page.evaluate === "function" ? await page.evaluate((s) => {`,
    `    const dpr = window.devicePixelRatio || 1;`,
    `    let rect = null;`,
    `    if (s) {`,
    `      const el = document.querySelector(s);`,
    `      if (el) {`,
    `        const r = el.getBoundingClientRect();`,
    `        if (r.width > 0 && r.height > 0) rect = { x: r.x, y: r.y, width: r.width, height: r.height };`,
    `      }`,
    `    }`,
    `    return { dpr, viewportWidth: window.innerWidth || 0, viewportHeight: window.innerHeight || 0, rect };`,
    `  }, sel) : { dpr: 1, viewportWidth: 0, viewportHeight: 0, rect: null };`,
    `  const dest = __cmpPaths[i];`,
    `  const shotRes = await page.screenshot({ path: dest });`,
    `  const actualPath = (typeof shotRes === "string" && shotRes) ? shotRes : dest;`,
    `  __shots.push({ label: String(st.label || ("State " + (i + 1))), badge: st.badge ? String(st.badge) : undefined, framePath: actualPath, metrics });`,
    `}`,
    `return { mode: "live", shots: __shots };`,
  ].join("\n");
}

export async function runEgoCompare(
  opts: EgoCompareOptions,
  sharedStore: CodemodeSharedStore,
  signal?: AbortSignal,
): Promise<EgoCompareResult> {
  const saved = getEgoState(sharedStore);
  const makeErr = (mode: "live" | "cards" | "images", error: string): EgoCompareResult => ({
    ok: false,
    mode,
    spaceId: saved.spaceId ?? null,
    pageLabel: saved.pageLabel ?? null,
    output: "",
    exitCode: null,
    consoleErrors: [],
    failedRequests: [],
    error,
    text: `visual.compare (${mode}) failed: ${error}`,
  });

  const hasImages = Array.isArray(opts.images) && opts.images.length > 0;
  const hasCards = Array.isArray(opts.options);
  const normalizedUrlPair =
    !Array.isArray(opts.urls) && !Array.isArray(opts.states) && !Array.isArray(opts.captures)
    && (typeof opts.urlA === "string" || typeof opts.urlB === "string")
      ? [
          ...(typeof opts.urlA === "string" && opts.urlA.trim() ? [{ label: "A", url: opts.urlA.trim() }] : []),
          ...(typeof opts.urlB === "string" && opts.urlB.trim() ? [{ label: "B", url: opts.urlB.trim() }] : []),
        ]
      : undefined;
  const liveStatesRaw = Array.isArray(opts.urls)
    ? opts.urls
    : Array.isArray(opts.states)
      ? opts.states
      : Array.isArray(opts.captures)
        ? opts.captures
        : normalizedUrlPair && normalizedUrlPair.length > 0
          ? normalizedUrlPair
          : undefined;
  const mode: "live" | "cards" | "images" = hasImages ? "images" : hasCards ? "cards" : "live";

  const outCheck = resolveOutputPngPath(
    opts.pngPath ?? opts.outputPath,
    mode === "cards" ? "compare-cards" : mode === "images" ? "compare-images" : "compare-live",
    opts.cwd,
  );
  if (!outCheck.ok) return makeErr(mode, outCheck.error);
  const pngPath = outCheck.path;

  if (mode === "images") {
    const rawImages = (opts.images ?? []).slice(0, 4);
    const stitchInputs: Array<{ png: Buffer; label: string; badge?: string }> = [];
    for (let i = 0; i < rawImages.length; i++) {
      const entry = rawImages[i];
      const imgPath = typeof entry === "string" ? entry : String(entry?.path ?? "");
      const label = typeof entry === "string" ? basename(imgPath) : String(entry?.label ?? basename(imgPath) ?? `Image ${i + 1}`);
      const badge = typeof entry === "object" && entry && typeof entry.badge === "string" && entry.badge ? entry.badge : undefined;
      if (!imgPath.trim()) return makeErr("images", `Image ${i + 1} is missing a valid path`);
      const valid = validateScreenshotPath(imgPath, opts.cwd);
      if (!valid.ok) return makeErr("images", valid.error);
      if (!existsSync(valid.path)) return makeErr("images", `Image ${i + 1} not found: ${imgPath}`);
      const buf = readFileSync(valid.path);
      if (!isPngBuffer(buf)) return makeErr("images", `Image ${i + 1} '${imgPath}' failed PNG magic-byte verification`);
      stitchInputs.push({ png: buf, label, ...(badge ? { badge } : {}) });
    }
    if (stitchInputs.length === 0) return makeErr("images", "visual.compare({ images }) requires at least 1 PNG path");
    const stitched = stitchPngStrip(stitchInputs, {
      maxColumns: stitchInputs.length,
      maxTileWidth: Math.max(240, Math.min(960, Math.floor(Number(opts.maxTileWidth) || 560))),
      labelScale: 2,
      headerHeight: 30,
      gap: 12,
      canvasBg: [241, 245, 249, 255],
      headerBg: [15, 23, 42, 255],
      headerFg: [248, 250, 252, 255],
      borderColor: [203, 213, 225, 255],
    });
    writeFileSync(pngPath, stitched.png);
    const imgRes = readScreenshotBlock(pngPath, opts.cwd);
    if (!imgRes.ok) return makeErr("images", imgRes.error);
    const labelsStr = stitchInputs.map((s) => s.label).join(" | ");
    const text = redactSecretsText([
      `👀 Image Compare (${stitchInputs.length} images): ${labelsStr}`,
      `Strip: ${stitched.width}×${stitched.height}px (${stitched.columns} cols, tile ${stitched.tileWidth}×${stitched.tileHeight}px)`,
    ].join("\n"));
    return {
      ok: true,
      mode: "images",
      spaceId: saved.spaceId ?? null,
      pageLabel: saved.pageLabel ?? null,
      output: "",
      exitCode: 0,
      consoleErrors: [],
      failedRequests: [],
      pngPath: imgRes.resolvedPath,
      screenshotPath: imgRes.resolvedPath,
      width: stitched.width,
      height: stitched.height,
      stateCount: stitchInputs.length,
      image: imgRes.block,
      text,
      value: undefined,
    };
  }

  if (mode === "cards") {
    const options = opts.options ?? [];
    if (options.length < 2 || options.length > 3) {
      return makeErr("cards", `visual.compare cards mode requires 2 to 3 options (got ${options.length})`);
    }
    const title = String(opts.title ?? "Visual Decision").trim() || "Visual Decision";
    const baselinePreserved = String(opts.baselinePreserved ?? opts.baselineNote ?? "").trim();
    const tokensRes = loadWorkspaceTokensCss(opts.tokensPath ?? opts.tokensCssPath, opts.cwd, isRestrictedReadOnlyContext(opts));
    if (!tokensRes.ok) return makeErr("cards", tokensRes.error);

    const boardWidth = Math.max(640, Math.min(1280, Math.floor(Number(opts.boardWidth) || (options.length === 2 ? 960 : 1180))));
    const margin = Math.max(0, Math.min(48, Math.floor(Number(opts.margin ?? 16))));
    const html = buildEgoCompareCardsHtml({
      title,
      baselinePreserved: baselinePreserved || undefined,
      options,
      tokensCss: tokensRes.css || undefined,
      boardWidth,
    });
    const dataUrl = `data:text/html;base64,${Buffer.from(html, "utf8").toString("base64")}`;
    const rawShotPath = makeTempPngPath("compare-board-raw");

    try {
      const jsBody = [
        EGO_VIEWPORT_MEDIA_HELPERS_JS,
        `const __dataUrl = ${JSON.stringify(dataUrl)};`,
        `const __rawPath = ${JSON.stringify(rawShotPath)};`,
        `const __margin = ${JSON.stringify(margin)};`,
        `const __dark = ${JSON.stringify(Boolean(opts.dark))};`,
        `if (!page) throw new Error("visual.compare requires an active page");`,
        `await __egoSetEmulatedMedia(page, { colorScheme: __dark ? "dark" : "light" });`,
        `await page.goto(__dataUrl);`,
        `const __measure = async () => await page.evaluate(async () => {`,
        `  if (document.fonts && document.fonts.ready) { try { await document.fonts.ready; } catch {} }`,
        `  await new Promise((r) => (typeof requestAnimationFrame === "function" ? requestAnimationFrame(() => requestAnimationFrame(r)) : setTimeout(r, 16)));`,
        `  const el = document.getElementById("__jeito_board__");`,
        `  const r = el ? el.getBoundingClientRect() : { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight };`,
        `  return {`,
        `    rect: { x: r.x, y: r.y, width: r.width, height: r.height },`,
        `    dpr: window.devicePixelRatio || 1,`,
        `    viewportWidth: window.innerWidth || 0,`,
        `    viewportHeight: window.innerHeight || 0,`,
        `  };`,
        `});`,
        `let __m = await __measure();`,
        `const __needW = Math.ceil(__m.rect.x + __m.rect.width + __margin * 2);`,
        `const __needH = Math.ceil(__m.rect.y + __m.rect.height + __margin * 2);`,
        `if ((__m.viewportWidth > 0 && __needW > __m.viewportWidth) || (__m.viewportHeight > 0 && __needH > __m.viewportHeight)) {`,
        `  await __egoSetViewport(page, Math.max(__needW, __m.viewportWidth), Math.max(__needH, __m.viewportHeight));`,
        `  __m = await __measure();`,
        `}`,
        `const __shotRes = await page.screenshot({ path: __rawPath });`,
        `const __actualPath = (typeof __shotRes === "string" && __shotRes) ? __shotRes : __rawPath;`,
        `return { mode: "cards", rawPath: __actualPath, measure: __m };`,
      ].join("\n");

      const base = await runEgoBrowser(jsBody, { ...opts, screenshot: false }, sharedStore, signal);
      if (!base.ok) {
        return {
          ...base,
          mode: "cards",
          output: redactSecretsText(base.output),
          ...(base.stderr ? { stderr: redactSecretsText(base.stderr) } : {}),
          ...(base.error ? { error: redactSecretsText(base.error) } : {}),
          text: `visual.compare (cards) failed: ${redactSecretsText(base.error || "unknown error")}`,
        };
      }

      const val = base.value && typeof base.value === "object" && !Array.isArray(base.value)
        ? (base.value as Record<string, unknown>)
        : {};
      const actualRawPath = typeof val.rawPath === "string" && val.rawPath ? val.rawPath : rawShotPath;
      const validRaw = validateScreenshotPath(actualRawPath, opts.cwd);
      if (!validRaw.ok) return makeErr("cards", validRaw.error);
      if (!existsSync(validRaw.path)) return makeErr("cards", `Raw decision board screenshot missing: ${validRaw.path}`);

      const measure = val.measure && typeof val.measure === "object"
        ? (val.measure as { rect?: Rect; dpr?: number; viewportWidth?: number; viewportHeight?: number })
        : {};
      const cropped = cropElementFromPng(
        readFileSync(validRaw.path),
        measure.rect ?? null,
        Number(measure.viewportWidth) || 0,
        Number(measure.viewportHeight) || 0,
        Number(measure.dpr) || 1,
        margin,
      );
      writeFileSync(pngPath, cropped.png);
      const imgRes = readScreenshotBlock(pngPath, opts.cwd);
      if (!imgRes.ok) return makeErr("cards", imgRes.error);

      const optSummary = options.map((o, idx) => {
        const id = String(o.id ?? String.fromCharCode(65 + idx)).trim() || String.fromCharCode(65 + idx);
        const rec = o.recommended ? " (Recommended)" : "";
        const brief = o.summary ? ` — ${o.summary.trim().slice(0, 72)}` : "";
        return `${id}${rec}: ${o.label}${brief}`;
      }).join(" | ");
      const ids = options.map((o, idx) => String(o.id ?? String.fromCharCode(65 + idx)).trim() || String.fromCharCode(65 + idx));
      const textLines = [
        `👀 Decision: ${title}`,
        ...(baselinePreserved ? [`✅ Baseline Preserved: ${baselinePreserved}`] : []),
        optSummary,
        `Reply ${ids.join(" / ")} (${cropped.width}×${cropped.height}px auto-cropped from ${cropped.rawWidth}×${cropped.rawHeight}px)`,
      ];
      const text = redactSecretsText(textLines.join("\n"));

      return {
        ...base,
        ok: true,
        mode: "cards",
        pngPath: imgRes.resolvedPath,
        screenshotPath: imgRes.resolvedPath,
        width: cropped.width,
        height: cropped.height,
        rawWidth: cropped.rawWidth,
        rawHeight: cropped.rawHeight,
        cropRect: cropped.cropRect,
        optionCount: options.length,
        image: imgRes.block,
        text,
        output: redactSecretsText(base.output),
        ...(base.stderr ? { stderr: redactSecretsText(base.stderr) } : {}),
        value: undefined,
      };
    } finally {
      safeUnlinkTempFiles([rawShotPath], pngPath);
    }
  }

  // Mode A — Live App Multi-State Strip
  const states = (liveStatesRaw ?? []).filter((s) => s && typeof s === "object");
  if (states.length === 0) {
    return makeErr("live", "visual.compare requires either `urls`/`states` (1-3 live states) or `options` (2-3 decision cards)");
  }
  if (states.length > 3) {
    return makeErr("live", `visual.compare supports at most 3 side-by-side states (got ${states.length})`);
  }

  const tempPaths = states.map((_, i) => makeTempPngPath(`compare-state-${i}`));
  const margin = Math.max(0, Math.min(48, Math.floor(Number(opts.margin ?? 12))));
  const vpExtracted = extractViewportOpts(opts);
  try {
    const jsBody = buildEgoCompareLiveScript({
      baseUrl: opts.url,
      states,
      framePaths: tempPaths,
      sharedSelector: opts.selector,
      viewportWidth: vpExtracted.viewportWidth,
      viewportHeight: vpExtracted.viewportHeight,
      viewportMobile: vpExtracted.viewportMobile,
      dark: opts.dark,
      savedRefs: getSavedTabRefs(saved, opts.page),
    });
    const base = await runEgoBrowser(jsBody, { ...opts, screenshot: false }, sharedStore, signal);
    if (!base.ok) {
      return {
        ...base,
        mode: "live",
        output: redactSecretsText(base.output),
        ...(base.stderr ? { stderr: redactSecretsText(base.stderr) } : {}),
        ...(base.error ? { error: redactSecretsText(base.error) } : {}),
        text: `visual.compare (live) failed: ${redactSecretsText(base.error || "unknown error")}`,
      };
    }
    const val = base.value && typeof base.value === "object" && !Array.isArray(base.value)
      ? (base.value as Record<string, unknown>)
      : {};
    const rawShots = Array.isArray(val.shots) ? (val.shots as Array<Record<string, unknown>>) : [];
    if (rawShots.length === 0) return makeErr("live", "visual.compare produced 0 state captures");

    const stitchInputs: Array<{ png: Buffer; label: string; badge?: string }> = [];
    let firstRawW = 0;
    let firstRawH = 0;
    for (let i = 0; i < rawShots.length; i++) {
      const sh = rawShots[i]!;
      const fp = typeof sh.framePath === "string" && sh.framePath ? sh.framePath : tempPaths[i]!;
      const valid = validateScreenshotPath(fp, opts.cwd);
      if (!valid.ok) return makeErr("live", valid.error);
      if (!existsSync(valid.path)) return makeErr("live", `State ${i + 1} screenshot missing: ${valid.path}`);
      const metrics = sh.metrics && typeof sh.metrics === "object"
        ? (sh.metrics as { rect?: Rect | null; dpr?: number; viewportWidth?: number; viewportHeight?: number })
        : {};
      const cropped = cropElementFromPng(
        readFileSync(valid.path),
        metrics.rect ?? null,
        Number(metrics.viewportWidth) || 0,
        Number(metrics.viewportHeight) || 0,
        Number(metrics.dpr) || 1,
        metrics.rect ? margin : 0,
      );
      if (i === 0) {
        firstRawW = cropped.rawWidth;
        firstRawH = cropped.rawHeight;
      }
      stitchInputs.push({
        png: cropped.png,
        label: String(sh.label ?? states[i]?.label ?? `State ${i + 1}`),
        ...(typeof sh.badge === "string" && sh.badge ? { badge: sh.badge } : {}),
      });
    }

    const stitched = stitchPngStrip(stitchInputs, {
      maxColumns: stitchInputs.length,
      maxTileWidth: Math.max(240, Math.min(960, Math.floor(Number(opts.maxTileWidth) || 560))),
      labelScale: 2,
      headerHeight: 30,
      gap: 12,
      canvasBg: [241, 245, 249, 255],
      headerBg: [15, 23, 42, 255],
      headerFg: [248, 250, 252, 255],
      borderColor: [203, 213, 225, 255],
    });
    writeFileSync(pngPath, stitched.png);
    const imgRes = readScreenshotBlock(pngPath, opts.cwd);
    if (!imgRes.ok) return makeErr("live", imgRes.error);

    const labelsStr = stitchInputs.map((s) => s.label).join(" | ");
    const text = redactSecretsText([
      `👀 Live Compare (${stitchInputs.length} states): ${labelsStr}`,
      `Strip: ${stitched.width}×${stitched.height}px (${stitched.columns} cols, tile ${stitched.tileWidth}×${stitched.tileHeight}px)`,
    ].join("\n"));

    return {
      ...base,
      ok: true,
      mode: "live",
      pngPath: imgRes.resolvedPath,
      screenshotPath: imgRes.resolvedPath,
      width: stitched.width,
      height: stitched.height,
      ...(firstRawW > 0 ? { rawWidth: firstRawW, rawHeight: firstRawH } : {}),
      stateCount: stitchInputs.length,
      image: imgRes.block,
      text,
      output: redactSecretsText(base.output),
      ...(base.stderr ? { stderr: redactSecretsText(base.stderr) } : {}),
      value: undefined,
    };
  } finally {
    safeUnlinkTempFiles(tempPaths, pngPath);
  }
}

// ---------------------------------------------------------------------------
// Piece 1A: ego.inspect & destructive-rerender-safe ego.actSequence
// ---------------------------------------------------------------------------

export interface EgoInspectOptions extends EgoRunOptions {
  url?: string;
  tokens?: boolean | string[];
  selectors?: string | string[];
  styles?: string[];
  stateExpr?: string;
  checkLayout?: boolean;
  viewportWidth?: number;
  viewportHeight?: number;
  maxElements?: number;
}

export interface EgoInspectElement {
  selector?: string;
  ref?: string;
  tag: string;
  id?: string;
  role?: string;
  type?: string;
  name?: string;
  text?: string;
  value?: string;
  sensitive?: boolean;
  scrubbed?: boolean;
  visible: boolean;
  disabled?: boolean;
  checked?: boolean;
  attrs?: Record<string, string>;
  styles?: Record<string, string>;
  rect: { x: number; y: number; width: number; height: number; right: number; bottom: number };
  source?: string;
  component?: string;
}

export interface EgoActiveElementInfo {
  tag: string;
  id?: string;
  role?: string;
  type?: string;
  name?: string;
  ref?: string;
  text?: string;
  value?: string;
  sensitive?: boolean;
}

export interface EgoInspectResult extends EgoRunResult {
  url?: string;
  title?: string;
  tokens: Record<string, string>;
  elements: EgoInspectElement[];
  activeElement: EgoActiveElementInfo | null;
  state: unknown;
  stateError?: string;
  layoutCollisions: EgoLayoutCollision[];
  collisionCount: number;
  diagErrors: EgoPageError[];
}

const EGO_SCRUB_HELPERS_JS = [
  `  const isAlwaysScrubbedEl = (el, inputType) => {`,
  `    if (!el) return false;`,
  `    const tag = String(el.tagName || "").toLowerCase();`,
  `    if (tag === "textarea") return true;`,
  `    if (tag === "input" && String(inputType || el.getAttribute?.("type") || el.type || "").toLowerCase() === "password") return true;`,
  `    const ceAttr = el.getAttribute?.("contenteditable");`,
  `    const ce = el.isContentEditable === true || ceAttr === "" || /^(?:true|plaintext-only)$/i.test(String(ceAttr || ""));`,
  `    if (ce) return true;`,
  `    return isSensitiveEl(el, inputType);`,
  `  };`,
  `  const extractSafeElementText = (el) => {`,
  `    if (!el) return "";`,
  `    const walk = (node, depth) => {`,
  `      if (!node || depth > 24) return "";`,
  `      if (node.nodeType === 3) return String(node.nodeValue || "");`,
  `      if (node.nodeType !== 1) return "";`,
  `      const t = String(node.tagName || "").toLowerCase();`,
  `      if (t === "script" || t === "style" || t === "noscript" || t === "template") return "";`,
  `      if (node !== el && isAlwaysScrubbedEl(node)) return " [REDACTED_SENSITIVE_FIELD] ";`,
  `      let acc = "";`,
  `      const kids = node.childNodes || [];`,
  `      for (let i = 0; i < kids.length; i++) {`,
  `        const chunk = walk(kids[i], depth + 1);`,
  `        if (chunk) acc += (acc ? " " : "") + chunk;`,
  `        if (acc.length > 400) break;`,
  `      }`,
  `      return acc;`,
  `    };`,
  `    return walk(el, 0).replace(/\\s+/g, " ").trim();`,
  `  };`,
  `  const readActiveElementInfo = () => {`,
  `    const ae = document.activeElement;`,
  `    if (!ae || ae === document.body || ae === document.documentElement) {`,
  `      return ae ? { tag: String(ae.tagName || "body").toLowerCase(), ...(ae.id ? { id: ae.id } : {}) } : null;`,
  `    }`,
  `    const tag = String(ae.tagName || "").toLowerCase();`,
  `    const inputType = tag === "input" ? String(ae.getAttribute?.("type") || ae.type || "text").toLowerCase() : undefined;`,
  `    const scrubbed = isAlwaysScrubbedEl(ae, inputType);`,
  `    const refAttr = ae.getAttribute?.("data-jeito-ref");`,
  `    const ariaLabel = String(ae.getAttribute?.("aria-label") || "").replace(/\\s+/g, " ").trim();`,
  `    const placeholder = String(ae.getAttribute?.("placeholder") || "").replace(/\\s+/g, " ").trim();`,
  `    const nameAttr = String(ae.getAttribute?.("name") || "").trim();`,
  `    const role = ae.getAttribute?.("role") || undefined;`,
  `    const rawText = scrubbed ? (ariaLabel || placeholder || nameAttr || "[REDACTED]") : String(ariaLabel || extractSafeElementText(ae) || "").replace(/\\s+/g, " ").trim().slice(0, 80);`,
  `    const out = {`,
  `      tag,`,
  `      ...(ae.id ? { id: ae.id } : {}),`,
  `      ...(role ? { role } : {}),`,
  `      ...(inputType ? { type: inputType } : {}),`,
  `      ...(nameAttr ? { name: nameAttr } : {}),`,
  `      ...(refAttr ? { ref: "@" + refAttr } : {}),`,
  `      ...(rawText ? { text: rawText } : {}),`,
  `      ...(scrubbed ? { sensitive: true } : {}),`,
  `    };`,
  `    if (tag === "input" || tag === "textarea" || tag === "select") {`,
  `      out.value = scrubbed ? "[REDACTED]" : String(ae.value ?? "").slice(0, 80);`,
  `    }`,
  `    return out;`,
  `  };`,
  `  const safeCloneState = (val, depth = 0, seen = new WeakSet()) => {`,
  `    if (val === null || val === undefined) return val;`,
  `    const t = typeof val;`,
  `    if (t === "string" || t === "number" || t === "boolean") return val;`,
  `    if (t === "bigint") return String(val);`,
  `    if (t !== "object") return undefined;`,
  `    if (depth > 6) return "[MaxDepth]";`,
  `    if (seen.has(val)) return "[Circular]";`,
  `    if (typeof Element !== "undefined" && val instanceof Element) return "<" + String(val.tagName || "el").toLowerCase() + (val.id ? "#" + val.id : "") + ">";`,
  `    seen.add(val);`,
  `    if (Array.isArray(val)) return val.slice(0, 100).map((x) => safeCloneState(x, depth + 1, seen));`,
  `    const out = {};`,
  `    const keys = Object.keys(val).slice(0, 80);`,
  `    for (const k of keys) {`,
  `      try {`,
  `        const v = safeCloneState(val[k], depth + 1, seen);`,
  `        if (v !== undefined) out[k] = v;`,
  `      } catch {}`,
  `    }`,
  `    return out;`,
  `  };`,
  `  const evalStateExpr = (expr) => {`,
  `    if (!expr || typeof expr !== "string" || !expr.trim()) return { ok: true, value: undefined };`,
  `    try {`,
  `      const fn = new Function("return (" + expr + ");");`,
  `      return { ok: true, value: safeCloneState(fn()) };`,
  `    } catch (err) {`,
  `      return { ok: false, error: err && err.message ? String(err.message) : String(err) };`,
  `    }`,
  `  };`,
].join("\n");

export function buildEgoInspectScript(options: {
  url?: string;
  tokens?: boolean | string[];
  selectors?: string[];
  styles?: string[];
  stateExpr?: string;
  checkLayout?: boolean;
  viewportWidth?: number;
  viewportHeight?: number;
  maxElements?: number;
} = {}): string {
  const cfg = JSON.stringify({
    url: typeof options.url === "string" && options.url.trim() ? options.url.trim() : null,
    tokensMode: Array.isArray(options.tokens) ? "explicit" : (options.tokens === false ? "none" : "auto"),
    tokenNames: Array.isArray(options.tokens) ? options.tokens.map(String).slice(0, 200) : [],
    selectors: Array.isArray(options.selectors) && options.selectors.length > 0 ? options.selectors.map(String).slice(0, 60) : null,
    styles: Array.isArray(options.styles) ? options.styles.map(String).slice(0, 40) : [],
    stateExpr: typeof options.stateExpr === "string" && options.stateExpr.trim() ? options.stateExpr.trim() : null,
    checkLayout: options.checkLayout !== false,
    viewportWidth: typeof options.viewportWidth === "number" && Number.isFinite(options.viewportWidth) && options.viewportWidth > 0
      ? Math.floor(options.viewportWidth) : null,
    viewportHeight: typeof options.viewportHeight === "number" && Number.isFinite(options.viewportHeight) && options.viewportHeight > 0
      ? Math.floor(options.viewportHeight) : null,
    maxElements: Math.max(1, Math.min(120, Math.floor(Number(options.maxElements) || 60))),
    interactiveSelector: EGO_XRAY_INTERACTIVE_SELECTOR,
  });

  return [
    `const __INSP_CFG__ = ${cfg};`,
    `if (!page || typeof page.evaluate !== "function") {`,
    `  throw new Error("ego.inspect() requires an active browser page");`,
    `}`,
    EGO_VIEWPORT_MEDIA_HELPERS_JS,
    `if (__INSP_CFG__.viewportWidth || __INSP_CFG__.viewportHeight) {`,
    `  const cur = typeof page.viewportSize === "function" ? page.viewportSize() : null;`,
    `  const vw = __INSP_CFG__.viewportWidth || (cur && cur.width) || 1280;`,
    `  const vh = __INSP_CFG__.viewportHeight || (cur && cur.height) || 800;`,
    `  await __egoSetViewport(page, vw, vh);`,
    `}`,
    `if (__INSP_CFG__.url && typeof page.goto === "function") {`,
    `  try { await page.goto(__INSP_CFG__.url, { waitUntil: "domcontentloaded" }); }`,
    `  catch { await page.goto(__INSP_CFG__.url); }`,
    `  if (__INSP_CFG__.viewportWidth || __INSP_CFG__.viewportHeight) {`,
    `    const cur = typeof page.viewportSize === "function" ? page.viewportSize() : null;`,
    `    const vw = __INSP_CFG__.viewportWidth || (cur && cur.width) || 1280;`,
    `    const vh = __INSP_CFG__.viewportHeight || (cur && cur.height) || 800;`,
    `    await __egoSetViewport(page, vw, vh);`,
    `  }`,
    `}`,
    `return await page.evaluate((cfg) => {`,
    EGO_FRAMEWORK_SOURCE_HELPERS_JS,
    EGO_IS_SENSITIVE_HELPER_JS,
    EGO_SCRUB_HELPERS_JS,
    EGO_LAYOUT_COLLISIONS_HELPER_JS,
    `  const tokens = {};`,
    `  if (cfg.tokensMode !== "none") {`,
    `    const tokenNames = new Set(cfg.tokenNames || []);`,
    `    if (cfg.tokensMode === "auto") {`,
    `      const addProps = (st) => {`,
    `        if (!st) return;`,
    `        for (let i = 0; i < st.length; i++) {`,
    `          const p = st[i];`,
    `          if (typeof p === "string" && p.startsWith("--")) tokenNames.add(p);`,
    `        }`,
    `      };`,
    `      const walkRules = (rules) => {`,
    `        if (!rules) return;`,
    `        for (const r of Array.from(rules)) {`,
    `          if (!r) continue;`,
    `          if (r.style) addProps(r.style);`,
    `          if (r.cssRules) walkRules(r.cssRules);`,
    `        }`,
    `      };`,
    `      try { for (const sheet of Array.from(document.styleSheets || [])) { try { walkRules(sheet.cssRules); } catch {} } } catch {}`,
    `      addProps(document.documentElement && document.documentElement.style);`,
    `      addProps(document.body && document.body.style);`,
    `    }`,
    `    const rootSt = typeof window.getComputedStyle === "function" && document.documentElement ? window.getComputedStyle(document.documentElement) : null;`,
    `    const bodySt = typeof window.getComputedStyle === "function" && document.body ? window.getComputedStyle(document.body) : null;`,
    `    for (const rawName of Array.from(tokenNames).sort().slice(0, 200)) {`,
    `      const cssName = rawName.startsWith("--") ? rawName : "--" + rawName;`,
    `      const vRoot = rootSt ? String(rootSt.getPropertyValue(cssName) || "").trim() : "";`,
    `      const vBody = !vRoot && bodySt ? String(bodySt.getPropertyValue(cssName) || "").trim() : "";`,
    `      tokens[rawName] = vRoot || vBody || "";`,
    `    }`,
    `  }`,
    `  const toKebab = (s) => String(s || "").replace(/[A-Z]/g, (m) => "-" + m.toLowerCase());`,
    `  const elements = [];`,
    `  const elEntries = [];`,
    `  const seen = new Set();`,
    `  const pushEl = (el, matchedSel) => {`,
    `    if (!el || seen.has(el) || elements.length >= cfg.maxElements) return;`,
    `    seen.add(el);`,
    `    const st = typeof window.getComputedStyle === "function" ? window.getComputedStyle(el) : null;`,
    `    const rawRect = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : { x: 0, y: 0, width: 0, height: 0, right: 0, bottom: 0 };`,
    `    const width = Math.round(Number(rawRect.width || 0) * 10) / 10;`,
    `    const height = Math.round(Number(rawRect.height || 0) * 10) / 10;`,
    `    const visible = Boolean((!st || (st.display !== "none" && st.visibility !== "hidden" && st.opacity !== "0")) && (width > 0 || height > 0));`,
    `    if (!matchedSel && !visible) return;`,
    `    const x = Math.round(Number(rawRect.x ?? rawRect.left ?? 0) * 10) / 10;`,
    `    const y = Math.round(Number(rawRect.y ?? rawRect.top ?? 0) * 10) / 10;`,
    `    const right = Math.round(Number(rawRect.right ?? (x + width)) * 10) / 10;`,
    `    const bottom = Math.round(Number(rawRect.bottom ?? (y + height)) * 10) / 10;`,
    `    const tag = String(el.tagName || "div").toLowerCase();`,
    `    const role = el.getAttribute?.("role") || undefined;`,
    `    const inputType = tag === "input" ? String(el.getAttribute?.("type") || el.type || "text").toLowerCase() : undefined;`,
    `    const scrubbed = isAlwaysScrubbedEl(el, inputType);`,
    `    const ariaLabel = String(el.getAttribute?.("aria-label") || "").replace(/\\s+/g, " ").trim();`,
    `    const placeholder = String(el.getAttribute?.("placeholder") || "").replace(/\\s+/g, " ").trim();`,
    `    const nameAttr = String(el.getAttribute?.("name") || "").trim();`,
    `    const refAttr = el.getAttribute?.("data-jeito-ref");`,
    `    const text = scrubbed`,
    `      ? "[REDACTED]"`,
    `      : String(ariaLabel || extractSafeElementText(el) || placeholder || "").replace(/\\s+/g, " ").trim().slice(0, 120);`,
    `    let value;`,
    `    const ceAttr = el.getAttribute?.("contenteditable");`,
    `    const isCe = el.isContentEditable === true || ceAttr === "" || /^(?:true|plaintext-only)$/i.test(String(ceAttr || ""));`,
    `    if (tag === "input" || tag === "textarea" || tag === "select" || isCe) {`,
    `      if (scrubbed) value = "[REDACTED]";`,
    `      else if (el.value !== undefined && el.value !== null) value = String(el.value).slice(0, 120);`,
    `    }`,
    `    const attrs = {};`,
    `    if (el.attributes) {`,
    `      for (const a of Array.from(el.attributes)) {`,
    `        const an = String(a.name || "");`,
    `        if (!an || an === "style" || an === "data-jeito-ref") continue;`,
    `        if (an === "aria-selected" || an === "aria-expanded" || an === "aria-pressed" || an === "aria-checked" || an === "aria-current" || an === "aria-label" || an === "tabindex" || an === "disabled" || an === "href" || an.startsWith("data-") || (an === "value" && !scrubbed)) {`,
    `          attrs[an] = scrubbed && (an === "value" || /secret|token|pass|auth/i.test(an)) ? "[REDACTED]" : String(a.value ?? "").slice(0, 120);`,
    `        }`,
    `      }`,
    `    }`,
    `    let stylesOut;`,
    `    if (cfg.styles && cfg.styles.length > 0 && st) {`,
    `      stylesOut = {};`,
    `      for (const prop of cfg.styles) {`,
    `        const direct = prop.startsWith("--") ? st.getPropertyValue(prop) : (st.getPropertyValue(toKebab(prop)) || st[prop] || "");`,
    `        stylesOut[prop] = String(direct || "").trim();`,
    `      }`,
    `    }`,
    `    const fw = resolveFrameworkSource(el);`,
    `    const entry = {`,
    `      ...(matchedSel ? { selector: matchedSel } : {}),`,
    `      ...(refAttr ? { ref: "@" + refAttr } : {}),`,
    `      tag,`,
    `      ...(el.id ? { id: el.id } : {}),`,
    `      ...(role ? { role } : {}),`,
    `      ...(inputType ? { type: inputType } : {}),`,
    `      ...(nameAttr ? { name: nameAttr } : {}),`,
    `      ...(text ? { text } : {}),`,
    `      ...(value !== undefined ? { value } : {}),`,
    `      ...(scrubbed ? { sensitive: true, scrubbed: true } : {}),`,
    `      visible,`,
    `      ...(el.disabled ? { disabled: true } : {}),`,
    `      ...(typeof el.checked === "boolean" && (inputType === "checkbox" || inputType === "radio") ? { checked: el.checked } : {}),`,
    `      ...(Object.keys(attrs).length > 0 ? { attrs } : {}),`,
    `      ...(stylesOut ? { styles: stylesOut } : {}),`,
    `      rect: { x, y, width, height, right, bottom },`,
    `      ...(fw && fw.source ? { source: fw.source } : {}),`,
    `      ...(fw && fw.component ? { component: fw.component } : {}),`,
    `    };`,
    `    elements.push(entry);`,
    `    elEntries.push({ ...entry, _el: el });`,
    `  };`,
    `  if (Array.isArray(cfg.selectors)) {`,
    `    for (const sel of cfg.selectors) {`,
    `      try {`,
    `        for (const el of Array.from(document.querySelectorAll(sel))) pushEl(el, sel);`,
    `      } catch {}`,
    `    }`,
    `  } else {`,
    `    for (const el of Array.from(document.querySelectorAll(cfg.interactiveSelector))) pushEl(el, undefined);`,
    `  }`,
    `  const activeElement = readActiveElementInfo();`,
    `  const stateEval = evalStateExpr(cfg.stateExpr);`,
    `  const layoutCollisions = cfg.checkLayout ? collectLayoutCollisions(document, Array.isArray(cfg.selectors) ? null : elEntries, resolveFrameworkSource) : [];`,
    `  return {`,
    `    url: typeof window.location?.href === "string" ? window.location.href : undefined,`,
    `    title: typeof document.title === "string" ? document.title : undefined,`,
    `    tokens,`,
    `    elements,`,
    `    activeElement,`,
    `    state: stateEval.ok ? stateEval.value : undefined,`,
    `    ...(stateEval.ok ? {} : { stateError: stateEval.error }),`,
    `    layoutCollisions,`,
    `  };`,
    `}, __INSP_CFG__);`,
  ].join("\n");
}

export async function runEgoInspect(
  opts: EgoInspectOptions,
  sharedStore: CodemodeSharedStore,
  signal?: AbortSignal,
): Promise<EgoInspectResult> {
  const selectors = typeof opts.selectors === "string"
    ? [opts.selectors]
    : Array.isArray(opts.selectors)
      ? opts.selectors.map(String)
      : undefined;
  const jsBody = buildEgoInspectScript({
    url: opts.url,
    tokens: opts.tokens,
    selectors,
    styles: opts.styles,
    stateExpr: opts.stateExpr,
    checkLayout: opts.checkLayout !== false,
    viewportWidth: opts.viewportWidth,
    viewportHeight: opts.viewportHeight,
    maxElements: opts.maxElements,
  });
  const base = await runEgoBrowser(jsBody, opts, sharedStore, signal);
  const rawVal = base.value && typeof base.value === "object" && !Array.isArray(base.value)
    ? (base.value as Record<string, unknown>)
    : {};
  const tokensRaw = rawVal.tokens && typeof rawVal.tokens === "object" && !Array.isArray(rawVal.tokens)
    ? (rawVal.tokens as Record<string, unknown>)
    : {};
  const tokens: Record<string, string> = {};
  for (const [k, v] of Object.entries(tokensRaw)) {
    tokens[k] = redactSecretsText(String(v ?? "").trim());
  }
  const elements = redactSecretsValue(
    Array.isArray(rawVal.elements) ? (rawVal.elements as EgoInspectElement[]) : [],
  );
  const activeElement = rawVal.activeElement && typeof rawVal.activeElement === "object"
    ? (redactSecretsValue(rawVal.activeElement) as EgoActiveElementInfo)
    : null;
  const state = rawVal.state !== undefined ? redactSecretsValue(rawVal.state) : undefined;
  const stateError = typeof rawVal.stateError === "string" ? redactSecretsText(rawVal.stateError) : undefined;
  const layoutCollisions = redactSecretsValue(
    Array.isArray(rawVal.layoutCollisions) ? (rawVal.layoutCollisions as EgoLayoutCollision[]) : [],
  );
  const diagErrors = redactSecretsValue(Array.isArray(base.pageErrors) ? base.pageErrors : []) as EgoPageError[];
  const url = typeof rawVal.url === "string" ? redactSecretsText(rawVal.url) : undefined;
  const title = typeof rawVal.title === "string" ? redactSecretsText(rawVal.title) : undefined;

  return {
    ...base,
    output: redactSecretsText(base.output),
    ...(base.stderr ? { stderr: redactSecretsText(base.stderr) } : {}),
    ...(base.error ? { error: redactSecretsText(base.error) } : {}),
    value: undefined,
    ...(url ? { url } : {}),
    ...(title ? { title } : {}),
    tokens,
    elements,
    activeElement,
    state,
    ...(stateError ? { stateError } : {}),
    layoutCollisions,
    collisionCount: layoutCollisions.length,
    diagErrors,
  };
}

export interface EgoActStep {
  ref?: string;
  selector?: string;
  action: "click" | "focus" | "press" | "fill" | "select" | "hover";
  key?: string;
  value?: string | string[];
  waitMs?: number;
}

export interface EgoActSequenceOptions extends EgoRunOptions {
  url?: string;
  stateExpr?: string;
  checkLayout?: boolean;
  viewportWidth?: number;
  viewportHeight?: number;
}

export interface EgoActStepResult {
  step: number;
  ok: boolean;
  action: string;
  ref?: string;
  selector?: string;
  usedDomFallback?: boolean;
  activeElement: EgoActiveElementInfo | null;
  stateDelta?: Record<string, { from: unknown; to: unknown }> | { before: unknown; after: unknown } | null;
  changedAttrs?: Record<string, { from: string | null; to: string | null }>;
  layoutCollisions?: EgoLayoutCollision[];
  error?: string;
}

export interface EgoActSequenceResult extends EgoRunResult {
  steps: EgoActStepResult[];
  finalUrl?: string;
  finalActiveElement: EgoActiveElementInfo | null;
  finalState?: unknown;
  layoutCollisions: EgoLayoutCollision[];
  collisionCount: number;
  diagErrors: EgoPageError[];
}

export function buildEgoActSequenceScript(options: {
  steps: Array<EgoActStep & { attrId?: string; savedRef?: EgoSavedRef }>;
  url?: string;
  stateExpr?: string;
  checkLayout?: boolean;
  viewportWidth?: number;
  viewportHeight?: number;
}): string {
  const cfg = JSON.stringify({
    steps: options.steps,
    url: typeof options.url === "string" && options.url.trim() ? options.url.trim() : null,
    stateExpr: typeof options.stateExpr === "string" && options.stateExpr.trim() ? options.stateExpr.trim() : null,
    checkLayout: options.checkLayout === true,
    viewportWidth: typeof options.viewportWidth === "number" && Number.isFinite(options.viewportWidth) && options.viewportWidth > 0
      ? Math.floor(options.viewportWidth) : null,
    viewportHeight: typeof options.viewportHeight === "number" && Number.isFinite(options.viewportHeight) && options.viewportHeight > 0
      ? Math.floor(options.viewportHeight) : null,
  });

  return [
    `const __SEQ_CFG__ = ${cfg};`,
    `if (!page || typeof page.evaluate !== "function") {`,
    `  throw new Error("ego.actSequence() requires an active browser page");`,
    `}`,
    EGO_VIEWPORT_MEDIA_HELPERS_JS,
    `if (__SEQ_CFG__.viewportWidth || __SEQ_CFG__.viewportHeight) {`,
    `  const cur = typeof page.viewportSize === "function" ? page.viewportSize() : null;`,
    `  const vw = __SEQ_CFG__.viewportWidth || (cur && cur.width) || 1280;`,
    `  const vh = __SEQ_CFG__.viewportHeight || (cur && cur.height) || 800;`,
    `  await __egoSetViewport(page, vw, vh);`,
    `}`,
    `if (__SEQ_CFG__.url && typeof page.goto === "function") {`,
    `  try { await page.goto(__SEQ_CFG__.url, { waitUntil: "domcontentloaded" }); }`,
    `  catch { await page.goto(__SEQ_CFG__.url); }`,
    `}`,
    `const __diffState = (before, after) => {`,
    `  if (before === undefined && after === undefined) return null;`,
    `  const bs = JSON.stringify(before);`,
    `  const as = JSON.stringify(after);`,
    `  if (bs === as) return null;`,
    `  if (before && after && typeof before === "object" && typeof after === "object" && !Array.isArray(before) && !Array.isArray(after)) {`,
    `    const delta = {};`,
    `    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);`,
    `    for (const k of keys) {`,
    `      if (JSON.stringify(before[k]) !== JSON.stringify(after[k])) delta[k] = { from: before[k], to: after[k] };`,
    `    }`,
    `    return Object.keys(delta).length > 0 ? delta : null;`,
    `  }`,
    `  return { before, after };`,
    `};`,
    `const __diffAttrs = (before, after) => {`,
    `  const out = {};`,
    `  const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);`,
    `  for (const k of keys) {`,
    `    const bv = before && k in before ? before[k] : null;`,
    `    const av = after && k in after ? after[k] : null;`,
    `    if (bv !== av) out[k] = { from: bv, to: av };`,
    `  }`,
    `  return out;`,
    `};`,
    `const __snapPage = async (sel, savedRef, attrId, includeLayout) => await page.evaluate(({ sel, savedRef, attrId, stateExpr, includeLayout }) => {`,
    EGO_FRAMEWORK_SOURCE_HELPERS_JS,
    EGO_IS_SENSITIVE_HELPER_JS,
    EGO_SCRUB_HELPERS_JS,
    EGO_LAYOUT_COLLISIONS_HELPER_JS,
    `  const findEl = () => {`,
    `    let el = sel ? document.querySelector(sel) : null;`,
    `    if (!el && savedRef) {`,
    `      const norm = (s) => String(s || "").replace(/\\s+/g, " ").trim().toLowerCase();`,
    `      const want = norm(savedRef.label || (savedRef.sensitive ? "" : savedRef.text) || savedRef.placeholder || savedRef.name);`,
    `      el = Array.from(document.querySelectorAll(savedRef.tag || "*")).find((c) => {`,
    `        if (!c) return false;`,
    `        if (savedRef.role && (c.getAttribute?.("role") || "") !== savedRef.role) return false;`,
    `        if (savedRef.name && (c.getAttribute?.("name") || "") === savedRef.name) return true;`,
    `        if (!want) return true;`,
    `        const got = norm(c.getAttribute?.("aria-label") || c.innerText || c.textContent || c.getAttribute?.("placeholder") || c.getAttribute?.("name"));`,
    `        return got === want || got.includes(want);`,
    `      }) || null;`,
    `      if (el && attrId && typeof el.setAttribute === "function") el.setAttribute("data-jeito-ref", attrId);`,
    `    }`,
    `    return el;`,
    `  };`,
    `  const el = findEl();`,
    `  const attrs = {};`,
    `  let sensitive = false;`,
    `  let rawValue = undefined;`,
    `  if (el) {`,
    `    const tag = String(el.tagName || "").toLowerCase();`,
    `    const inputType = tag === "input" ? String(el.getAttribute?.("type") || el.type || "text").toLowerCase() : undefined;`,
    `    sensitive = isAlwaysScrubbedEl(el, inputType);`,
    `    if (el.attributes) {`,
    `      for (const a of Array.from(el.attributes)) {`,
    `        const an = String(a.name || "");`,
    `        if (!an || an === "data-jeito-ref") continue;`,
    `        if (an === "class" || an === "disabled" || an === "checked" || an === "tabindex" || an.startsWith("aria-") || an.startsWith("data-")) {`,
    `          attrs[an] = String(a.value ?? "").slice(0, 120);`,
    `        }`,
    `      }`,
    `    }`,
    `    if (tag === "input" || tag === "textarea" || tag === "select") {`,
    `      rawValue = String(el.value ?? "");`,
    `      attrs.value = sensitive ? "[REDACTED]" : rawValue.slice(0, 120);`,
    `    }`,
    `  }`,
    `  const st = evalStateExpr(stateExpr);`,
    `  const layoutCollisions = includeLayout ? collectLayoutCollisions(document, null, resolveFrameworkSource) : [];`,
    `  return {`,
    `    found: Boolean(el),`,
    `    sensitive,`,
    `    rawValue: sensitive ? undefined : rawValue,`,
    `    attrs,`,
    `    activeElement: readActiveElementInfo(),`,
    `    state: st.ok ? st.value : undefined,`,
    `    url: typeof window.location?.href === "string" ? window.location.href : "",`,
    `    layoutCollisions,`,
    `  };`,
    `}, { sel, savedRef, attrId, stateExpr: __SEQ_CFG__.stateExpr, includeLayout });`,
    `const __domDispatch = async (sel, savedRef, attrId, step) => await page.evaluate(({ sel, savedRef, attrId, step }) => {`,
    `  const findEl = () => {`,
    `    let el = sel ? document.querySelector(sel) : null;`,
    `    if (!el && savedRef) {`,
    `      const norm = (s) => String(s || "").replace(/\\s+/g, " ").trim().toLowerCase();`,
    `      const want = norm(savedRef.label || (savedRef.sensitive ? "" : savedRef.text) || savedRef.placeholder || savedRef.name);`,
    `      el = Array.from(document.querySelectorAll(savedRef.tag || "*")).find((c) => {`,
    `        if (!c) return false;`,
    `        if (savedRef.role && (c.getAttribute?.("role") || "") !== savedRef.role) return false;`,
    `        if (savedRef.name && (c.getAttribute?.("name") || "") === savedRef.name) return true;`,
    `        if (!want) return true;`,
    `        const got = norm(c.getAttribute?.("aria-label") || c.innerText || c.textContent || c.getAttribute?.("placeholder") || c.getAttribute?.("name"));`,
    `        return got === want || got.includes(want);`,
    `      }) || null;`,
    `      if (el && attrId && typeof el.setAttribute === "function") el.setAttribute("data-jeito-ref", attrId);`,
    `    }`,
    `    return el;`,
    `  };`,
    `  if (step.action === "press") {`,
    `    const target = sel || savedRef ? findEl() : null;`,
    `    if (target && document.activeElement !== target) target.focus?.();`,
    `    const active = document.activeElement || target || document.body;`,
    `    const key = String(step.key || "");`,
    `    active?.dispatchEvent?.(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));`,
    `    active?.dispatchEvent?.(new KeyboardEvent("keyup", { key, bubbles: true, cancelable: true }));`,
    `    return { ok: true };`,
    `  }`,
    `  const el = findEl();`,
    `  if (!el) return { ok: false, error: "Element not found for " + (step.ref || step.selector || step.action) };`,
    `  if (step.action === "click") {`,
    `    if (typeof el.click === "function") el.click();`,
    `    else el.dispatchEvent?.(new Event("click", { bubbles: true }));`,
    `    return { ok: true };`,
    `  }`,
    `  if (step.action === "focus") {`,
    `    el.focus?.();`,
    `    el.dispatchEvent?.(new Event("focus", { bubbles: false }));`,
    `    return { ok: true };`,
    `  }`,
    `  if (step.action === "hover") {`,
    `    el.dispatchEvent?.(new Event("mouseover", { bubbles: true }));`,
    `    el.dispatchEvent?.(new Event("mouseenter", { bubbles: false }));`,
    `    return { ok: true };`,
    `  }`,
    `  if (step.action === "fill") {`,
    `    el.focus?.();`,
    `    const strVal = String(step.value ?? "");`,
    `    const isCe = Boolean(el.isContentEditable === true || el.getAttribute?.("contenteditable") === "" || String(el.getAttribute?.("contenteditable") || "").toLowerCase() === "true");`,
    `    if (isCe && el.tagName !== "INPUT" && el.tagName !== "TEXTAREA") {`,
    `      el.textContent = strVal;`,
    `    } else {`,
    `      const proto = el.tagName === "TEXTAREA" ? (typeof HTMLTextAreaElement !== "undefined" ? HTMLTextAreaElement.prototype : null) : (typeof HTMLInputElement !== "undefined" ? HTMLInputElement.prototype : null);`,
    `      const setter = proto ? Object.getOwnPropertyDescriptor(proto, "value")?.set : null;`,
    `      if (setter) setter.call(el, strVal); else el.value = strVal;`,
    `    }`,
    `    el.dispatchEvent?.(new Event("input", { bubbles: true }));`,
    `    // If input handler triggered synchronous DOM replacement (innerHTML = ""), dispatch change on connected replacement if needed`,
    `    if (el.isConnected) {`,
    `      el.dispatchEvent?.(new Event("change", { bubbles: true }));`,
    `    } else {`,
    `      const replaced = findEl();`,
    `      if (replaced && replaced.isConnected) replaced.dispatchEvent?.(new Event("change", { bubbles: true }));`,
    `    }`,
    `    return { ok: true };`,
    `  }`,
    `  if (step.action === "select") {`,
    `    const vals = Array.isArray(step.value) ? step.value.map(String) : [String(step.value ?? "")];`,
    `    if (el.options && typeof el.options.length === "number") {`,
    `      for (const opt of Array.from(el.options)) {`,
    `        opt.selected = vals.includes(String(opt.value)) || vals.includes(String(opt.textContent || "").trim());`,
    `      }`,
    `    }`,
    `    el.value = vals[0] ?? "";`,
    `    el.dispatchEvent?.(new Event("input", { bubbles: true }));`,
    `    el.dispatchEvent?.(new Event("change", { bubbles: true }));`,
    `    return { ok: true };`,
    `  }`,
    `  return { ok: false, error: "Unsupported action: " + String(step.action) };`,
    `}, { sel, savedRef, attrId, step });`,
    `const __results = [];`,
    `let __lastSnap = null;`,
    `for (let idx = 0; idx < __SEQ_CFG__.steps.length; idx++) {`,
    `  const step = __SEQ_CFG__.steps[idx];`,
    `  const sel = step.attrId ? ('[data-jeito-ref="' + step.attrId + '"]') : (step.selector || null);`,
    `  const before = await __snapPage(sel, step.savedRef || null, step.attrId || null, false);`,
    `  let ok = true;`,
    `  let usedDomFallback = false;`,
    `  let error;`,
    `  try {`,
    `    if (step.action === "press") {`,
    `      if (sel) {`,
    `        await page.evaluate((s) => { const e = document.querySelector(s); if (e && document.activeElement !== e) e.focus?.(); }, sel);`,
    `      }`,
    `      if (page.keyboard && typeof page.keyboard.press === "function") {`,
    `        await page.keyboard.press(String(step.key || ""));`,
    `      } else {`,
    `        usedDomFallback = true;`,
    `        const r = await __domDispatch(sel, step.savedRef || null, step.attrId || null, step);`,
    `        if (!r.ok) { ok = false; error = r.error; }`,
    `      }`,
    `    } else if (step.action === "fill") {`,
    `      const strVal = String(step.value ?? "");`,
    `      let pwOk = false;`,
    `      if (sel && typeof page.fill === "function") {`,
    `        try {`,
    `          await page.fill(sel, strVal, { timeout: 2500 });`,
    `          pwOk = true;`,
    `        } catch (fillErr) {`,
    `          // Destructive synchronous rerender (innerHTML = "") detaches element during Playwright verifyFillOutcome:`,
    `          // check if replacement DOM already applied the value; otherwise fall back to .value + bubbling input/change.`,
    `          const probeAfter = await __snapPage(sel, step.savedRef || null, step.attrId || null, false);`,
    `          if (probeAfter.found && !probeAfter.sensitive && probeAfter.rawValue === strVal) {`,
    `            pwOk = true;`,
    `            usedDomFallback = true;`,
    `          } else {`,
    `            usedDomFallback = true;`,
    `            const r = await __domDispatch(sel, step.savedRef || null, step.attrId || null, step);`,
    `            if (r.ok) pwOk = true; else { ok = false; error = r.error || String(fillErr?.message || fillErr); }`,
    `          }`,
    `        }`,
    `      } else {`,
    `        usedDomFallback = true;`,
    `        const r = await __domDispatch(sel, step.savedRef || null, step.attrId || null, step);`,
    `        if (r.ok) pwOk = true; else { ok = false; error = r.error; }`,
    `      }`,
    `      if (!pwOk && ok) { ok = false; error = "fill failed"; }`,
    `    } else if (step.action === "click") {`,
    `      let done = false;`,
    `      if (sel && typeof page.click === "function") {`,
    `        try { await page.click(sel, { timeout: 2500 }); done = true; } catch {}`,
    `      }`,
    `      if (!done) {`,
    `        usedDomFallback = true;`,
    `        const r = await __domDispatch(sel, step.savedRef || null, step.attrId || null, step);`,
    `        if (!r.ok) { ok = false; error = r.error; }`,
    `      }`,
    `    } else if (step.action === "focus") {`,
    `      let done = false;`,
    `      if (sel && typeof page.focus === "function") {`,
    `        try { await page.focus(sel, { timeout: 2500 }); done = true; } catch {}`,
    `      }`,
    `      if (!done) {`,
    `        usedDomFallback = true;`,
    `        const r = await __domDispatch(sel, step.savedRef || null, step.attrId || null, step);`,
    `        if (!r.ok) { ok = false; error = r.error; }`,
    `      }`,
    `    } else if (step.action === "select") {`,
    `      let done = false;`,
    `      if (sel && typeof page.selectOption === "function") {`,
    `        try { await page.selectOption(sel, step.value, { timeout: 2500 }); done = true; } catch {}`,
    `      }`,
    `      if (!done) {`,
    `        usedDomFallback = true;`,
    `        const r = await __domDispatch(sel, step.savedRef || null, step.attrId || null, step);`,
    `        if (!r.ok) { ok = false; error = r.error; }`,
    `      }`,
    `    } else if (step.action === "hover") {`,
    `      let done = false;`,
    `      if (sel && typeof page.hover === "function") {`,
    `        try { await page.hover(sel, { timeout: 2500 }); done = true; } catch {}`,
    `      }`,
    `      if (!done) {`,
    `        usedDomFallback = true;`,
    `        const r = await __domDispatch(sel, step.savedRef || null, step.attrId || null, step);`,
    `        if (!r.ok) { ok = false; error = r.error; }`,
    `      }`,
    `    } else {`,
    `      ok = false;`,
    `      error = "Unsupported step action: " + String(step.action);`,
    `    }`,
    `    if (typeof step.waitMs === "number" && step.waitMs > 0) {`,
    `      await new Promise((r) => setTimeout(r, Math.min(5000, Math.floor(step.waitMs))));`,
    `    }`,
    `  } catch (err) {`,
    `    ok = false;`,
    `    error = err && err.message ? String(err.message) : String(err);`,
    `  }`,
    `  const isLast = idx === __SEQ_CFG__.steps.length - 1;`,
    `  const after = await __snapPage(sel, step.savedRef || null, step.attrId || null, Boolean(__SEQ_CFG__.checkLayout || isLast));`,
    `  __lastSnap = after;`,
    `  __results.push({`,
    `    step: idx + 1,`,
    `    ok,`,
    `    action: step.action,`,
    `    ...(step.ref ? { ref: step.ref } : {}),`,
    `    ...(step.selector ? { selector: step.selector } : {}),`,
    `    ...(usedDomFallback ? { usedDomFallback: true } : {}),`,
    `    activeElement: after.activeElement,`,
    `    stateDelta: __diffState(before.state, after.state),`,
    `    changedAttrs: __diffAttrs(before.attrs, after.attrs),`,
    `    layoutCollisions: after.layoutCollisions || [],`,
    `    ...(error ? { error } : {}),`,
    `  });`,
    `}`,
    `return {`,
    `  ok: __results.every((r) => r.ok),`,
    `  steps: __results,`,
    `  finalUrl: __lastSnap?.url || "",`,
    `  finalActiveElement: __lastSnap?.activeElement || null,`,
    `  finalState: __lastSnap?.state,`,
    `  layoutCollisions: __lastSnap?.layoutCollisions || [],`,
    `};`,
  ].join("\n");
}

export async function runEgoActSequence(
  stepsInput: EgoActStep[],
  opts: EgoActSequenceOptions,
  sharedStore: CodemodeSharedStore,
  signal?: AbortSignal,
): Promise<EgoActSequenceResult> {
  const saved = getEgoState(sharedStore);
  if (!Array.isArray(stepsInput) || stepsInput.length === 0) {
    return {
      ok: false,
      spaceId: saved.spaceId ?? null,
      pageLabel: saved.pageLabel ?? null,
      output: "",
      exitCode: null,
      steps: [],
      finalActiveElement: null,
      layoutCollisions: [],
      collisionCount: 0,
      diagErrors: [],
      error: "ego.actSequence requires a non-empty array of steps",
    };
  }
  const normalizedSteps: Array<EgoActStep & { attrId?: string; savedRef?: EgoSavedRef }> = [];
  const sensitiveSecrets: string[] = [];
  for (const rawStep of stepsInput.slice(0, 64)) {
    if (!rawStep || typeof rawStep !== "object") continue;
    const action = String(rawStep.action || "").trim().toLowerCase() as EgoActStep["action"];
    const normRef = typeof rawStep.ref === "string" && rawStep.ref.trim() ? normalizeEgoRef(rawStep.ref) : undefined;
    const savedRef = normRef ? getSavedTabRefs(saved, opts.page)?.[normRef.ref] : undefined;
    if (action === "fill" && typeof rawStep.value === "string" && rawStep.value.length > 0 && savedRef?.sensitive) {
      sensitiveSecrets.push(rawStep.value);
    }
    normalizedSteps.push({
      ...(normRef ? { ref: normRef.ref, attrId: normRef.attrId, savedRef } : {}),
      ...(typeof rawStep.selector === "string" && rawStep.selector.trim() ? { selector: rawStep.selector.trim() } : {}),
      action,
      ...(typeof rawStep.key === "string" ? { key: rawStep.key } : {}),
      ...(rawStep.value !== undefined ? { value: rawStep.value } : {}),
      ...(typeof rawStep.waitMs === "number" ? { waitMs: rawStep.waitMs } : {}),
    });
  }
  const jsBody = buildEgoActSequenceScript({
    steps: normalizedSteps,
    url: opts.url,
    stateExpr: opts.stateExpr,
    checkLayout: opts.checkLayout,
    viewportWidth: opts.viewportWidth,
    viewportHeight: opts.viewportHeight,
  });
  const base = await runEgoBrowser(jsBody, opts, sharedStore, signal);
  const scrubStr = (s: string): string => {
    let out = redactSecretsText(s);
    for (const sec of sensitiveSecrets) {
      if (sec) out = out.split(sec).join("[REDACTED]");
    }
    return out;
  };
  const rawVal = base.value && typeof base.value === "object" && !Array.isArray(base.value)
    ? (base.value as Record<string, unknown>)
    : {};
  const steps = redactSecretsValue(Array.isArray(rawVal.steps) ? (rawVal.steps as EgoActStepResult[]) : []);
  const layoutCollisions = redactSecretsValue(
    Array.isArray(rawVal.layoutCollisions) ? (rawVal.layoutCollisions as EgoLayoutCollision[]) : [],
  );
  const diagErrors = redactSecretsValue(Array.isArray(base.pageErrors) ? base.pageErrors : []) as EgoPageError[];
  const seqOk = Boolean(base.ok && rawVal.ok !== false && steps.every((s) => s.ok));

  return {
    ...base,
    ok: seqOk,
    output: scrubStr(base.output),
    ...(base.stderr ? { stderr: scrubStr(base.stderr) } : {}),
    ...(base.error ? { error: scrubStr(base.error) } : {}),
    value: undefined,
    steps,
    ...(typeof rawVal.finalUrl === "string" ? { finalUrl: scrubStr(rawVal.finalUrl) } : {}),
    finalActiveElement: rawVal.finalActiveElement && typeof rawVal.finalActiveElement === "object"
      ? (redactSecretsValue(rawVal.finalActiveElement) as EgoActiveElementInfo)
      : null,
    ...(rawVal.finalState !== undefined ? { finalState: redactSecretsValue(rawVal.finalState) } : {}),
    layoutCollisions,
    collisionCount: layoutCollisions.length,
    diagErrors,
  };
}

// ============================================================================
// 7. Named Browser Tab Helpers (`ego.tab(name).goto(...)` & `.audit(...)`)
// ============================================================================

export interface EgoTabGotoOptions extends EgoRunOptions {
  force?: boolean;
  waitUntil?: string;
}

export interface EgoTabGotoResult extends EgoRunResult {
  tab: string;
  url: string;
  title: string;
  reused: boolean;
}

export async function runEgoTabGoto(
  tabNameInput: string,
  urlInput: string,
  opts: EgoTabGotoOptions,
  sharedStore: CodemodeSharedStore,
  signal?: AbortSignal,
): Promise<EgoTabGotoResult> {
  const tab = String(tabNameInput ?? "").trim() || "main";
  const targetUrl = String(urlInput ?? "").trim();
  if (!targetUrl) {
    const saved = getEgoState(sharedStore);
    return {
      ok: false,
      tab,
      url: "",
      title: "",
      reused: false,
      spaceId: saved.spaceId ?? null,
      pageLabel: saved.tabs?.[tab]?.pageLabel ?? tab,
      output: "",
      exitCode: null,
      consoleErrors: [],
      failedRequests: [],
      error: "ego.tab(name).goto(url) requires a non-empty URL",
    };
  }
  const force = Boolean(opts.force);
  const waitUntil = typeof opts.waitUntil === "string" && opts.waitUntil.trim() ? opts.waitUntil.trim() : undefined;
  const jsBody = [
    `const __TARGET_URL__ = ${JSON.stringify(targetUrl)};`,
    `const __FORCE__ = ${JSON.stringify(force)};`,
    `const __WAIT_UNTIL__ = ${JSON.stringify(waitUntil ?? null)};`,
    `const __normUrl = (u) => { try { return new URL(String(u || "")).href; } catch { return String(u || "").trim(); } };`,
    `let __curUrl = "";`,
    `if (page && typeof page.url === "function") {`,
    `  try { __curUrl = String((await Promise.resolve(page.url())) || ""); } catch {}`,
    `}`,
    `const __reused = !__FORCE__ && Boolean(__curUrl) && __normUrl(__curUrl) === __normUrl(__TARGET_URL__);`,
    `if (!__reused) {`,
    `  if (page && typeof page.goto === "function") {`,
    `    await (__WAIT_UNTIL__ ? page.goto(__TARGET_URL__, { waitUntil: __WAIT_UNTIL__ }) : page.goto(__TARGET_URL__));`,
    `  } else {`,
    `    throw new Error("ego.tab.goto requires an active page with goto()");`,
    `  }`,
    `}`,
    `let __finalUrl = __curUrl || __TARGET_URL__;`,
    `if (page && typeof page.url === "function") {`,
    `  try { const u = await Promise.resolve(page.url()); if (typeof u === "string" && u) __finalUrl = u; } catch {}`,
    `}`,
    `let __title = "";`,
    `if (page && typeof page.title === "function") {`,
    `  try { __title = String((await Promise.resolve(page.title())) || ""); } catch {}`,
    `} else if (page && typeof page.evaluate === "function") {`,
    `  try { __title = String((await page.evaluate(() => document.title || "")) || ""); } catch {}`,
    `}`,
    `return { url: __finalUrl, title: __title, reused: __reused };`,
  ].join("\n");

  const base = await runEgoBrowser(
    jsBody,
    { ...opts, page: tab },
    sharedStore,
    signal,
  );
  const rawVal = base.value && typeof base.value === "object" && !Array.isArray(base.value)
    ? (base.value as Record<string, unknown>)
    : {};
  const finalUrl = typeof rawVal.url === "string" && rawVal.url ? redactSecretsText(rawVal.url) : redactSecretsText(targetUrl);
  const title = typeof rawVal.title === "string" ? redactSecretsText(rawVal.title) : "";
  const reused = Boolean(rawVal.reused);
  const { value: _dropGotoVal, ...baseRest } = base;
  return {
    ...baseRest,
    tab,
    url: finalUrl,
    title,
    reused,
  };
}

export interface EgoTabAuditOptions extends EgoRunOptions {
  url?: string;
  force?: boolean;
  checkLayout?: boolean;
  viewports?: Array<{ width: number; height: number; name?: string }>;
  selector?: string;
  maxElements?: number;
}

export async function runEgoTabAudit(
  tabNameInput: string,
  opts: EgoTabAuditOptions,
  sharedStore: CodemodeSharedStore,
  signal?: AbortSignal,
): Promise<EgoRunResult & { tab: string }> {
  const tab = String(tabNameInput ?? "").trim() || "main";
  const auditCfg = {
    ...(opts.checkLayout !== undefined ? { checkLayout: opts.checkLayout } : {}),
    ...(Array.isArray(opts.viewports) ? { viewports: opts.viewports } : {}),
    ...(typeof opts.selector === "string" ? { selector: opts.selector } : {}),
    ...(typeof opts.maxElements === "number" ? { maxElements: opts.maxElements } : {}),
  };
  const jsBody = [
    `const __OPT_URL__ = ${JSON.stringify(typeof opts.url === "string" && opts.url.trim() ? opts.url.trim() : null)};`,
    `const __FORCE__ = ${JSON.stringify(Boolean(opts.force))};`,
    `const __AUDIT_CFG__ = ${JSON.stringify(auditCfg)};`,
    `const __normUrl = (u) => { try { return new URL(String(u || "")).href; } catch { return String(u || "").trim(); } };`,
    `if (__OPT_URL__ && page && typeof page.goto === "function") {`,
    `  let __cur = "";`,
    `  if (typeof page.url === "function") { try { __cur = String((await Promise.resolve(page.url())) || ""); } catch {} }`,
    `  if (__FORCE__ || !__cur || __normUrl(__cur) !== __normUrl(__OPT_URL__)) {`,
    `    await page.goto(__OPT_URL__);`,
    `  }`,
    `}`,
    `if (!page || typeof page.audit !== "function") throw new Error("ego.tab.audit requires an active wrapped page");`,
    `return await page.audit(__AUDIT_CFG__);`,
  ].join("\n");

  const base = await runEgoBrowser(
    jsBody,
    { ...opts, page: tab },
    sharedStore,
    signal,
  );
  const rawVal = base.value && typeof base.value === "object" && !Array.isArray(base.value)
    ? (base.value as Record<string, unknown>)
    : undefined;
  return {
    ...(rawVal ?? {}),
    ...base,
    tab,
  };
}

export interface EgoTabEvalOptions extends EgoRunOptions {
  isFn?: boolean;
  arg?: unknown;
}

const EGO_NODE_PLAYWRIGHT_RE =
  /\b(?:await\s+page\b|page\.(?:goto|click|fill|locator|evaluate|title|url|waitFor\w*|screenshot|audit|styles|setViewport\w*|keyboard|mouse|frame\w*|content|reload|goBack|goForward|press|type|check|uncheck|selectOption|hover|focus|getBy\w*|setContent|addStyleTag|addScriptTag)\b|task\.(?:page|pages|newPage)\b)/;

function buildBrowserPageEvaluateBody(rawCode: string, isFn?: boolean, arg?: unknown): string {
  const trimmed = rawCode.trim();
  if (!trimmed) return "return undefined;";
  const AsyncFn = Object.getPrototypeOf(async function () {}).constructor as new (...a: string[]) => (...args: unknown[]) => Promise<unknown>;
  const looksLikeFn = Boolean(isFn) || /^(?:async\s+)?(?:\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>|function\b)/.test(trimmed);
  if (looksLikeFn) {
    let fnExpr = trimmed;
    try {
      new Function(`return (${fnExpr});`);
    } catch {
      const normalized = fnExpr.startsWith("async ") ? `async function ${fnExpr.slice(6)}` : `function ${fnExpr}`;
      try {
        new Function(`return (${normalized});`);
        fnExpr = normalized;
      } catch {}
    }
    if (arg !== undefined) {
      return `const __evalArg = ${JSON.stringify(arg)};\nreturn await page.evaluate((${fnExpr}), __evalArg);`;
    }
    return `return await page.evaluate((${fnExpr}));`;
  }
  const noTrailingSemi = trimmed.replace(/;\s*$/, "").trim();
  let isExpr = false;
  if (
    noTrailingSemi
    && !/\breturn\b/.test(noTrailingSemi)
    && !/^(?:const|let|var|if|for|while|do|switch|try|throw|class|function)\b/.test(noTrailingSemi)
  ) {
    try {
      new AsyncFn(`return (${noTrailingSemi});`);
      isExpr = true;
    } catch {}
  }
  if (isExpr) {
    return `return await page.evaluate(async () => (${noTrailingSemi}));`;
  }
  return `return await page.evaluate(async () => {\n${rawCode}\n});`;
}

export async function runEgoTabEval(
  tabNameInput: string,
  codeOrFn: string,
  opts: EgoTabEvalOptions,
  sharedStore: CodemodeSharedStore,
  signal?: AbortSignal,
): Promise<EgoRunResult & { tab: string }> {
  const tab = String(tabNameInput ?? "").trim() || "main";
  const rawCode = String(codeOrFn ?? "");
  const jsBody = !opts.isFn && EGO_NODE_PLAYWRIGHT_RE.test(rawCode)
    ? rawCode
    : buildBrowserPageEvaluateBody(rawCode, opts.isFn, opts.arg);
  const { isFn: _compiledFn, ...restOpts } = opts;
  const base = await runEgoBrowser(
    jsBody,
    { ...restOpts, page: tab },
    sharedStore,
    signal,
  );
  return {
    ...base,
    tab,
  };
}

export interface EgoTabClient {
  readonly name: string;
  goto(url: string, opts?: Record<string, unknown>): Promise<unknown>;
  snapshot(opts?: Record<string, unknown>): Promise<unknown>;
  act(ref: unknown, action?: unknown, opts?: Record<string, unknown>): Promise<unknown>;
  clickText(text: string, opts?: Record<string, unknown>): Promise<unknown>;
  fillReact(selector: string, value: string, opts?: Record<string, unknown>): Promise<unknown>;
  eval(fnOrExpr: string | ((...args: any[]) => unknown), opts?: Record<string, unknown>): Promise<unknown>;
  run(nodeScript: string | ((...args: any[]) => unknown), opts?: Record<string, unknown>): Promise<unknown>;
  audit(opts?: Record<string, unknown>): Promise<unknown>;
}

export interface EgoTabClickTextOptions extends EgoRunOptions {
  exact?: boolean;
  selector?: string;
  index?: number;
  waitAfterMs?: number;
}

export async function runEgoTabClickText(
  tabNameInput: string,
  textInput: string,
  opts: EgoTabClickTextOptions,
  sharedStore: CodemodeSharedStore,
  signal?: AbortSignal,
): Promise<EgoRunResult & { tab: string; clicked: boolean; matchedText?: string; tag?: string; matchedCount?: number }> {
  const tab = String(tabNameInput ?? "").trim() || "main";
  const needle = String(textInput ?? "").trim();
  if (!needle) {
    return {
      ok: false,
      tab,
      clicked: false,
      spaceId: null,
      pageLabel: tab,
      output: "",
      exitCode: null,
      consoleErrors: [],
      failedRequests: [],
      error: "ego.tab(name).clickText(text) requires non-empty text",
    };
  }
  const cfg = JSON.stringify({
    needle,
    exact: opts.exact === true,
    selector: typeof opts.selector === "string" && opts.selector.trim() ? opts.selector.trim() : "",
    index: typeof opts.index === "number" && Number.isFinite(opts.index) && opts.index >= 0 ? Math.floor(opts.index) : 0,
    waitAfterMs: typeof opts.waitAfterMs === "number" && Number.isFinite(opts.waitAfterMs) ? Math.max(0, Math.min(5000, Math.floor(opts.waitAfterMs))) : 150,
    interactiveSel: EGO_SNAPSHOT_INTERACTIVE_SELECTOR,
  });
  const jsBody = [
    `const __CT_CFG__ = ${cfg};`,
    `if (!page || typeof page.evaluate !== "function") throw new Error("ego.tab.clickText requires an active browser page");`,
    `const __found = await page.evaluate((c) => {`,
    `  const norm = (s) => String(s || "").replace(/\\s+/g, " ").trim().toLowerCase();`,
    `  const want = norm(c.needle);`,
    `  const isVis = (el) => {`,
    `    if (!el || typeof el.getBoundingClientRect !== "function") return false;`,
    `    const r = el.getBoundingClientRect();`,
    `    if ((r.width || 0) <= 0 && (r.height || 0) <= 0) return false;`,
    `    try {`,
    `      const cs = window.getComputedStyle(el);`,
    `      if (cs && (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity || "1") === 0)) return false;`,
    `    } catch {}`,
    `    return true;`,
    `  };`,
    `  const labelOf = (el) => {`,
    `    const t = String(el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim();`,
    `    const a = String(el.getAttribute?.("aria-label") || "").replace(/\\s+/g, " ").trim();`,
    `    const ti = String(el.getAttribute?.("title") || "").replace(/\\s+/g, " ").trim();`,
    `    return { text: t, aria: a, title: ti, best: t || a || ti };`,
    `  };`,
    `  const pickFrom = (nodes) => {`,
    `    const exactHits = [];`,
    `    const subHits = [];`,
    `    for (const el of nodes) {`,
    `      if (!isVis(el) || el.disabled) continue;`,
    `      const info = labelOf(el);`,
    `      const cands = [norm(info.text), norm(info.aria), norm(info.title)].filter(Boolean);`,
    `      if (cands.some((v) => v === want)) exactHits.push({ el, info, len: info.best.length });`,
    `      else if (!c.exact && cands.some((v) => v.includes(want))) subHits.push({ el, info, len: info.best.length });`,
    `    }`,
    `    if (exactHits.length > 0) return exactHits.sort((a, b) => a.len - b.len);`,
    `    if (subHits.length > 0) return subHits.sort((a, b) => a.len - b.len);`,
    `    return [];`,
    `  };`,
    `  const scopeRoot = c.selector ? document.querySelector(c.selector) : document;`,
    `  if (!scopeRoot) return { found: false, reason: "Selector not found: " + c.selector };`,
    `  let hits = pickFrom(Array.from(scopeRoot.querySelectorAll(c.interactiveSel + ',[onclick],[data-testid],[data-date],[data-time]')));`,
    `  if (hits.length === 0) {`,
    `    hits = pickFrom(Array.from(scopeRoot.querySelectorAll("div,span,li,td,label,p,h1,h2,h3,h4,h5,h6")));`,
    `  }`,
    `  if (hits.length === 0) return { found: false, reason: "No visible element matched text: " + c.needle };`,
    `  const picked = hits[Math.min(c.index, hits.length - 1)];`,
    `  const el = picked.el;`,
    `  for (const prev of Array.from(document.querySelectorAll("[data-jeito-click-text]"))) prev.removeAttribute("data-jeito-click-text");`,
    `  el.setAttribute("data-jeito-click-text", "1");`,
    `  try { el.scrollIntoView({ block: "center", inline: "center" }); } catch {}`,
    `  return { found: true, matchedText: picked.info.best.slice(0, 120), tag: String(el.tagName || "").toLowerCase(), matchedCount: hits.length };`,
    `}, __CT_CFG__);`,
    `if (!__found?.found) throw new Error("clickText: " + (__found?.reason || "element not found"));`,
    `let __clicked = false;`,
    `if (typeof page.click === "function") { try { await page.click('[data-jeito-click-text="1"]'); __clicked = true; } catch {} }`,
    `if (!__clicked) {`,
    `  await page.evaluate(() => { const el = document.querySelector('[data-jeito-click-text="1"]'); if (el && typeof el.click === "function") el.click(); });`,
    `}`,
    `await page.evaluate(() => { for (const el of Array.from(document.querySelectorAll("[data-jeito-click-text]"))) el.removeAttribute("data-jeito-click-text"); });`,
    `if (__CT_CFG__.waitAfterMs > 0) await new Promise((r) => setTimeout(r, __CT_CFG__.waitAfterMs));`,
    `const __after = await page.evaluate(() => ({ url: typeof window.location?.href === "string" ? window.location.href : "", title: typeof document.title === "string" ? document.title : "" }));`,
    `return { clicked: true, matchedText: __found.matchedText, tag: __found.tag, matchedCount: __found.matchedCount, url: __after.url, title: __after.title };`,
  ].join("\n");
  const base = await runEgoBrowser(jsBody, { ...opts, page: tab }, sharedStore, signal);
  const val = base.value && typeof base.value === "object" && !Array.isArray(base.value)
    ? (base.value as Record<string, unknown>)
    : {};
  return {
    ...base,
    tab,
    clicked: Boolean(base.ok && val.clicked),
    ...(typeof val.matchedText === "string" ? { matchedText: val.matchedText } : {}),
    ...(typeof val.tag === "string" ? { tag: val.tag } : {}),
    ...(typeof val.matchedCount === "number" ? { matchedCount: val.matchedCount } : {}),
  };
}

/** Shared client wrapper for `ego.tab(name)` used by V8 REPL and mirrored into QuickJS / Node bridge preludes. */
export function createEgoTabClient(
  tabName: unknown,
  callOp: (op: string, payload: Record<string, unknown>) => Promise<unknown>,
  forwardImage?: (res: unknown) => unknown,
  spaceScope?: string | number | null,
): EgoTabClient {
  const rawTab = String(tabName ?? "").trim() || "main";
  const isUrlTab = /^https?:\/\//i.test(rawTab);
  const name = isUrlTab
    ? (rawTab.replace(/^https?:\/\//i, "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "main")
    : rawTab;
  const spaceExtra = spaceScope !== undefined && spaceScope !== null && String(spaceScope).trim() !== ""
    ? { space: spaceScope }
    : {};
  const fwd = (res: unknown) => (typeof forwardImage === "function" ? forwardImage(res) : res);
  const tagTab = (res: unknown) => (res && typeof res === "object" ? { ...(res as Record<string, unknown>), tab: name } : res);
  return {
    name,
    async goto(url: string, opts: Record<string, unknown> = {}) {
      return fwd(await callOp("ego.tabGoto", { ...spaceExtra, tab: name, url: String(url ?? ""), ...(opts && typeof opts === "object" ? opts : {}) }));
    },
    async snapshot(opts: Record<string, unknown> = {}) {
      return tagTab(await callOp("ego.snapshot", { ...spaceExtra, ...(isUrlTab ? { url: rawTab } : {}), ...(opts && typeof opts === "object" ? opts : {}), page: name }));
    },
    async act(ref: unknown, action?: unknown, opts: Record<string, unknown> = {}) {
      const payload = ref && typeof ref === "object" && !Array.isArray(ref)
        ? { ...spaceExtra, ...(ref as Record<string, unknown>), page: name }
        : { ...spaceExtra, ref: String(ref ?? ""), action, ...(opts && typeof opts === "object" ? opts : {}), page: name };
      return tagTab(fwd(await callOp("ego.act", payload)));
    },
    async clickText(text: string, opts: Record<string, unknown> = {}) {
      return tagTab(fwd(await callOp("ego.tabClickText", { ...spaceExtra, tab: name, text: String(text ?? ""), ...(opts && typeof opts === "object" ? opts : {}) })));
    },
    async fillReact(selector: string, value: string, opts: Record<string, unknown> = {}) {
      return tagTab(fwd(await callOp("ego.tabFillReact", { ...spaceExtra, tab: name, selector: String(selector ?? ""), value: String(value ?? ""), ...(opts && typeof opts === "object" ? opts : {}) })));
    },
    async eval(fnOrExpr: string | ((...args: any[]) => unknown), opts: Record<string, unknown> = {}) {
      const isFn = typeof fnOrExpr === "function";
      const code = isFn ? Function.prototype.toString.call(fnOrExpr) : String(fnOrExpr ?? "");
      return fwd(await callOp("ego.tabEval", { ...spaceExtra, tab: name, code, ...(isFn ? { isFn: true } : {}), ...(opts && typeof opts === "object" ? opts : {}) }));
    },
    async run(nodeScript: string | ((...args: any[]) => unknown), opts: Record<string, unknown> = {}) {
      const isFn = typeof nodeScript === "function";
      const code = isFn ? Function.prototype.toString.call(nodeScript) : String(nodeScript ?? "");
      return tagTab(fwd(await callOp("ego.run", { ...spaceExtra, code, ...(isFn ? { isFn: true } : {}), ...(opts && typeof opts === "object" ? opts : {}), page: name })));
    },
    async audit(opts: Record<string, unknown> = {}) {
      return fwd(await callOp("ego.tabAudit", { ...spaceExtra, tab: name, ...(opts && typeof opts === "object" ? opts : {}) }));
    },
  };
}

export interface EgoSpaceClient {
  readonly space: string | number | null;
  tab(nameOrUrl: string): EgoTabClient;
  run(codeOrFn: string | ((...args: any[]) => unknown), opts?: Record<string, unknown>): Promise<unknown>;
  snapshot(opts?: Record<string, unknown>): Promise<unknown>;
  audit(opts?: Record<string, unknown>): Promise<unknown>;
  act(ref: unknown, action?: unknown, opts?: Record<string, unknown>): Promise<unknown>;
  inspect(opts?: Record<string, unknown>): Promise<unknown>;
  actSequence(steps: unknown, opts?: Record<string, unknown>): Promise<unknown>;
}

export function createEgoSpaceClient(
  spaceIdOrName: string | number | undefined,
  callOp: (op: string, payload: Record<string, unknown>) => Promise<unknown>,
  forwardImage?: (res: unknown) => unknown,
): EgoSpaceClient {
  const normalizedSpace = spaceIdOrName === undefined || spaceIdOrName === null || String(spaceIdOrName).trim() === ""
    ? null
    : (typeof spaceIdOrName === "number" ? spaceIdOrName : String(spaceIdOrName).trim());
  const spaceExtra = normalizedSpace !== null ? { space: normalizedSpace } : {};
  const fwd = (res: unknown) => (typeof forwardImage === "function" ? forwardImage(res) : res);
  return {
    space: normalizedSpace,
    tab(nameOrUrl: string) {
      return createEgoTabClient(nameOrUrl, callOp, forwardImage, normalizedSpace);
    },
    async run(codeOrFn: string | ((...args: any[]) => unknown), opts: Record<string, unknown> = {}) {
      const isFn = typeof codeOrFn === "function";
      const code = isFn ? Function.prototype.toString.call(codeOrFn) : String(codeOrFn ?? "");
      return fwd(await callOp("ego.run", { ...spaceExtra, code, ...(isFn ? { isFn: true } : {}), ...(opts && typeof opts === "object" ? opts : {}) }));
    },
    async snapshot(opts: Record<string, unknown> = {}) {
      return await callOp("ego.snapshot", { ...spaceExtra, ...(opts && typeof opts === "object" ? opts : {}) });
    },
    async audit(opts: Record<string, unknown> = {}) {
      return fwd(await callOp("ego.tabAudit", { ...spaceExtra, ...(opts && typeof opts === "object" ? opts : {}) }));
    },
    async act(ref: unknown, action?: unknown, opts: Record<string, unknown> = {}) {
      const payload = ref && typeof ref === "object" && !Array.isArray(ref)
        ? { ...spaceExtra, ...(ref as Record<string, unknown>) }
        : { ...spaceExtra, ref: String(ref ?? ""), action, ...(opts && typeof opts === "object" ? opts : {}) };
      return fwd(await callOp("ego.act", payload));
    },
    async inspect(opts: Record<string, unknown> = {}) {
      const p = typeof opts === "string" ? { url: opts } : (opts && typeof opts === "object" ? opts : {});
      return await callOp("ego.inspect", { ...spaceExtra, ...p });
    },
    async actSequence(steps: unknown, opts: Record<string, unknown> = {}) {
      const p = Array.isArray(steps) ? { steps, ...(opts && typeof opts === "object" ? opts : {}) } : (steps && typeof steps === "object" ? { ...(steps as Record<string, unknown>), ...(opts && typeof opts === "object" ? opts : {}) } : {});
      return await callOp("ego.actSequence", { ...spaceExtra, ...p });
    },
  };
}

export async function runEgoTabFillReact(
  tabNameInput: string,
  selectorInput: string,
  valueInput: string,
  opts: EgoRunOptions & { blur?: boolean },
  sharedStore: CodemodeSharedStore,
  signal?: AbortSignal,
): Promise<EgoRunResult & { tab: string; filled: boolean; matched?: boolean; tag?: string; valueLength?: number }> {
  const tab = String(tabNameInput ?? "").trim() || "main";
  const selector = String(selectorInput ?? "").trim();
  const value = String(valueInput ?? "");
  if (!selector) {
    return {
      ok: false,
      tab,
      filled: false,
      spaceId: null,
      pageLabel: tab,
      output: "",
      exitCode: null,
      consoleErrors: [],
      failedRequests: [],
      error: "ego.tab(name).fillReact(selector, value) requires a non-empty selector",
    };
  }
  const jsBody = `return await page.fillReact(${JSON.stringify(selector)}, ${JSON.stringify(value)}, ${JSON.stringify({ blur: opts.blur !== false })});`;
  const base = await runEgoBrowser(jsBody, { ...opts, page: tab }, sharedStore, signal);
  const val = base.value && typeof base.value === "object" && !Array.isArray(base.value)
    ? (base.value as Record<string, unknown>)
    : {};
  return {
    ...base,
    tab,
    filled: Boolean(base.ok && val.filled),
    ...(typeof val.matched === "boolean" ? { matched: val.matched } : {}),
    ...(typeof val.tag === "string" ? { tag: val.tag } : {}),
    ...(typeof val.valueLength === "number" ? { valueLength: val.valueLength } : {}),
  };
}

/**
 * Compile an `ego.run(codeOrFn, opts)` input into executable JS body text for `buildEgoWrapperScript`.
 * - Real JS/TS closures `async (page, task) => ...` are TS-stripped via Node 24's `stripTypeScriptTypes`
 *   and invoked cleanly with `(page, task, data)` (while preserving raw string `ego.run("...")` 100% intact).
 */
export function compileEgoRunCode(
  codeOrFn: string | ((...args: any[]) => unknown),
  opts?: { isFn?: boolean; data?: unknown },
): string {
  const isFn = typeof codeOrFn === "function" || opts?.isFn === true;
  const raw = typeof codeOrFn === "function"
    ? Function.prototype.toString.call(codeOrFn)
    : String(codeOrFn ?? "");
  if (!isFn) {
    if (opts && opts.data !== undefined) {
      return `const data = ${JSON.stringify(opts.data)};\n${raw}`;
    }
    return raw;
  }
  let src = raw.trim();
  // Normalize object method shorthand (`async run(page) {}` -> `async function run(page) {}`)
  if (/^async\s+[A-Za-z_$][\w$]*\s*\(/.test(src) && !/^async\s+function\b/.test(src)) {
    src = src.replace(/^async\s+/, "async function ");
  } else if (/^[A-Za-z_$][\w$]*\s*\(/.test(src) && !/^(?:function\b|async\s*\()/.test(src)) {
    src = `function ${src}`;
  }
  let stripped = src;
  try {
    const wrapped = `const __egoFn = (${src});`;
    let out: string;
    try {
      out = stripTypeScriptTypes(wrapped, { mode: "strip" });
    } catch {
      out = stripTypeScriptTypes(wrapped, { mode: "transform" });
    }
    const m = /^\s*const\s+__egoFn\s*=\s*([\s\S]+?);\s*$/.exec(out.trim());
    if (m && m[1]) stripped = m[1].trim();
  } catch {}
  const dataLine = opts && opts.data !== undefined
    ? `const data = ${JSON.stringify(opts.data)};`
    : `const data = undefined;`;
  return [
    dataLine,
    `const __egoClosureFn = ${stripped};`,
    `return await __egoClosureFn(page, task, data);`,
  ].join("\n");
}

/** Build the serialized JS `tab(tabName) { ... }` method snippet for QuickJS and Node bridge preludes. */
export function buildEgoTabMethodSource(callExpr: string, forwardExpr?: string): string {
  const fwdOpen = forwardExpr ? `${forwardExpr}(` : "(";
  return (
    `tab(tabName,_sp){` +
    `const rawTab=String(tabName??"").trim()||"main";` +
    `const isUrl=/^https?:\\/\\//i.test(rawTab);` +
    `const name=isUrl?(rawTab.replace(/^https?:\\/\\//i,"").replace(/[^A-Za-z0-9._-]+/g,"-").replace(/^-+|-+$/g,"").slice(0,40)||"main"):rawTab;` +
    `const _sx=_sp!==undefined&&_sp!==null&&String(_sp).trim()!==""?{space:_sp}:{};` +
    `const _tag=(r)=>r&&typeof r==="object"?{...r,tab:name}:r;` +
    `return{` +
    `name,` +
    `async goto(url,opts={}){return await ${fwdOpen}await ${callExpr}("ego.tabGoto",{..._sx,tab:name,url:String(url??""),...(opts&&typeof opts==="object"?opts:{})}));},` +
    `async snapshot(opts={}){return _tag(await ${callExpr}("ego.snapshot",{..._sx,...(isUrl?{url:rawTab}:{}),...(opts&&typeof opts==="object"?opts:{}),page:name}));},` +
    `async act(ref,action,opts={}){const p=ref&&typeof ref==="object"&&!Array.isArray(ref)?{..._sx,...ref,page:name}:{..._sx,ref:String(ref??""),action,...(opts&&typeof opts==="object"?opts:{}),page:name};return _tag(await ${fwdOpen}await ${callExpr}("ego.act",p)));},` +
    `async clickText(text,opts={}){return _tag(await ${fwdOpen}await ${callExpr}("ego.tabClickText",{..._sx,tab:name,text:String(text??""),...(opts&&typeof opts==="object"?opts:{})})));},` +
    `async fillReact(selector,value,opts={}){return _tag(await ${fwdOpen}await ${callExpr}("ego.tabFillReact",{..._sx,tab:name,selector:String(selector??""),value:String(value??""),...(opts&&typeof opts==="object"?opts:{})})));},` +
    `async eval(fnOrExpr,opts={}){const isFn=typeof fnOrExpr==="function";const code=isFn?Function.prototype.toString.call(fnOrExpr):String(fnOrExpr??"");return await ${fwdOpen}await ${callExpr}("ego.tabEval",{..._sx,tab:name,code,...(isFn?{isFn:true}:{}),...(opts&&typeof opts==="object"?opts:{})}));},` +
    `async run(nodeScript,opts={}){const isFn=typeof nodeScript==="function";const code=isFn?Function.prototype.toString.call(nodeScript):String(nodeScript??"");return _tag(await ${fwdOpen}await ${callExpr}("ego.run",{..._sx,code,...(isFn?{isFn:true}:{}),...(opts&&typeof opts==="object"?opts:{}),page:name})));},` +
    `async audit(opts={}){return await ${fwdOpen}await ${callExpr}("ego.tabAudit",{..._sx,tab:name,...(opts&&typeof opts==="object"?opts:{})}));}` +
    `};}`
  );
}

/** Build the serialized JS `space(idOrName) { ... }` method snippet (zero newlines for QuickJS & Node). */
export function buildEgoSpaceMethodSource(callExpr: string, forwardExpr?: string): string {
  const fwdOpen = forwardExpr ? `${forwardExpr}(` : "(";
  return (
    `space(spaceIdOrName){` +
    `const sp=spaceIdOrName===undefined||spaceIdOrName===null||String(spaceIdOrName).trim()===""?null:(typeof spaceIdOrName==="number"?spaceIdOrName:String(spaceIdOrName).trim());` +
    `const _sx=sp!==null?{space:sp}:{};` +
    `return{` +
    `space:sp,` +
    `tab(nameOrUrl){return globalThis.ego.tab(nameOrUrl,sp);},` +
    `async run(codeOrFn,opts={}){const isFn=typeof codeOrFn==="function";const code=isFn?Function.prototype.toString.call(codeOrFn):String(codeOrFn??"");return await ${fwdOpen}await ${callExpr}("ego.run",{..._sx,code,...(isFn?{isFn:true}:{}),...(opts&&typeof opts==="object"?opts:{})}));},` +
    `async snapshot(opts={}){return await ${callExpr}("ego.snapshot",{..._sx,...(opts&&typeof opts==="object"?opts:{})});},` +
    `async audit(opts={}){return await ${fwdOpen}await ${callExpr}("ego.tabAudit",{..._sx,...(opts&&typeof opts==="object"?opts:{})}));},` +
    `async act(ref,action,opts={}){const p=ref&&typeof ref==="object"&&!Array.isArray(ref)?{..._sx,...ref}:{..._sx,ref:String(ref??""),action,...(opts&&typeof opts==="object"?opts:{})};return await ${fwdOpen}await ${callExpr}("ego.act",p));},` +
    `async inspect(opts={}){const p=typeof opts==="string"?{url:opts}:(opts&&typeof opts==="object"?opts:{});return await ${callExpr}("ego.inspect",{..._sx,...p});},` +
    `async actSequence(steps,opts={}){const p=Array.isArray(steps)?{steps,...(opts&&typeof opts==="object"?opts:{})}:(steps&&typeof steps==="object"?{...steps,...(opts&&typeof opts==="object"?opts:{})}:{});return await ${callExpr}("ego.actSequence",{..._sx,...p});}` +
    `};}`
  );
}
