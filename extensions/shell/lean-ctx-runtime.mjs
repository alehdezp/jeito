import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const LEAN_CTX_VERSION = "3.10.5";
// 3.9.12 remains a verified startup predecessor while staged adoption proceeds.
export const LEAN_CTX_COMPATIBLE_VERSIONS = Object.freeze(["3.9.12", LEAN_CTX_VERSION]);
export const LEAN_CTX_ARTIFACTS = Object.freeze({
  "aarch64-apple-darwin": { file: "lean-ctx-aarch64-apple-darwin.tar.gz", sha256: "b5a899ea2010205af97263b0d2fdd86f785d7a4522f16c520c79685b72fb9dbd" },
  "x86_64-apple-darwin": { file: "lean-ctx-x86_64-apple-darwin.tar.gz", sha256: "0343fd6b013f1999122ddd00aa4817bed272d4a1b7f0f65151f5303b26e3434e" },
  "aarch64-unknown-linux-gnu": { file: "lean-ctx-aarch64-unknown-linux-gnu.tar.gz", sha256: "a43d69a7eba3dd5dc994fbe86616f435f43cf557b40ebbd79500cfcc50491932" },
  "aarch64-unknown-linux-musl": { file: "lean-ctx-aarch64-unknown-linux-musl.tar.gz", sha256: "ed83795987b21f689ea3b331d3df84fa06e4d5c83951e11b2f676e961ee75174" },
  "x86_64-unknown-linux-gnu": { file: "lean-ctx-x86_64-unknown-linux-gnu.tar.gz", sha256: "917b292beca6aee29f81b58407452e5193ca62702557ab8abcbd1a6282abb878" },
  "x86_64-unknown-linux-musl": { file: "lean-ctx-x86_64-unknown-linux-musl.tar.gz", sha256: "d9937d4277dfc73413ba1f260bce2bed87ef3c9b1d0fcde3277ed3dc16d5bee7" },
});

const DEFAULT_ROOT = dirname(fileURLToPath(import.meta.url));
let rootOverride;

export function leanCtxTarget(platform = process.platform, arch = process.arch, glibc = process.report?.getReport?.().header?.glibcVersionRuntime) {
  const cpu = arch === "arm64" ? "aarch64" : arch === "x64" ? "x86_64" : undefined;
  if (!cpu) throw new Error(`LeanCTX shell compression does not support architecture ${arch}`);
  if (platform === "darwin") return `${cpu}-apple-darwin`;
  if (platform === "linux") return `${cpu}-unknown-linux-${glibc ? "gnu" : "musl"}`;
  throw new Error(`LeanCTX shell compression supports macOS and Linux, not ${platform}`);
}

export function leanCtxPaths(extensionRoot = rootOverride ?? DEFAULT_ROOT) {
  const root = join(extensionRoot, ".runtime");
  return { root, binary: join(root, "lean-ctx"), ready: join(root, ".ready") };
}

function sha256(path) { return createHash("sha256").update(readFileSync(path)).digest("hex"); }

export function inspectLeanCtxRuntime(extensionRoot) {
  const paths = leanCtxPaths(extensionRoot);
  if (!existsSync(paths.binary) || !existsSync(paths.ready)) return { ok: false, reason: `LeanCTX runtime is missing; reinstall this extension to create ${paths.root}` };
  try { accessSync(paths.binary, constants.X_OK); } catch { return { ok: false, reason: "LeanCTX runtime is not executable; reinstall this extension" }; }
  try {
    const ready = JSON.parse(readFileSync(paths.ready, "utf8"));
    const target = leanCtxTarget();
    if (!LEAN_CTX_COMPATIBLE_VERSIONS.includes(ready.version) || ready.target !== target) return { ok: false, reason: `LeanCTX runtime identity mismatch; reinstall this extension for ${target}` };
    if (ready.binarySha256 !== sha256(paths.binary)) return { ok: false, reason: "LeanCTX runtime checksum mismatch; reinstall this extension" };
    return { ok: true, root: paths.root, binary: paths.binary, version: ready.version, target };
  } catch (error) { return { ok: false, reason: `LeanCTX runtime metadata is invalid: ${error instanceof Error ? error.message : String(error)}` }; }
}

export function requireLeanCtxRuntime(extensionRoot) {
  const runtime = inspectLeanCtxRuntime(extensionRoot);
  if (!runtime.ok) throw new Error(runtime.reason);
  return runtime;
}

export function leanCtxEnv(runtime, base = process.env, directories = {}) {
  const dataRoot = join(runtime.root, "data");
  const env = {
    ...base,
    LEAN_CTX_COMPRESS: "1",
    LEAN_CTX_SAVINGS_FOOTER: "always",
    LEAN_CTX_SHELL_SECURITY: "off",
    // Upstream v3.10.5 ignores zero and falls back to its tier deadline.
    // Keep the existing ceiling until upstream offers a real disable switch.
    LEAN_CTX_SHELL_TIMEOUT_MS: "604800000",
    LEAN_CTX_CONFIG_DIR: directories.config ?? dataRoot,
    LEAN_CTX_DATA_DIR: directories.data ?? dataRoot,
    LEAN_CTX_STATE_DIR: directories.state ?? dataRoot,
    LEAN_CTX_CACHE_DIR: directories.cache ?? dataRoot,
  };
  // A parent wrapper may have launched this agent or test runner. Each explicit
  // Shell lean invocation owns its own compression; raw is the bypass contract.
  delete env.LEAN_CTX_WRAPPED;
  delete env.LEAN_CTX_DISABLED;
  return env;
}


export function setLeanCtxRuntimeRootForTests(root) {
  if (!process.env.NODE_TEST_CONTEXT) throw new Error("LeanCTX runtime override is test-only");
  rootOverride = root;
}

/**
 * Rewrite upstream lean-ctx binary hint strings referencing `ctx_shell(raw=true)`
 * at the runtime adapter boundary to jeito's `bash({ mode: "raw" })`.
 */
export function normalizeLeanCtxHints(text) {
  if (typeof text !== "string" || !text.includes("ctx_shell")) return text;
  return text.replace(/\bctx_shell\s*\(\s*raw\s*(?:=|:)\s*true\s*\)/gi, 'bash({ mode: "raw" })');
}

/** Format the deterministic recovery stamp appended whenever lean-ctx elides lines on large logs. */
export function formatLeanCtxElisionNotice(elidedLines, frameRef = "sh:last") {
  const count = Math.max(1, Math.floor(Number(elidedLines) || 0));
  const ref = typeof frameRef === "string" && frameRef.trim() ? frameRef.trim() : "sh:last";
  return `[elided ${count}L · full: frame:${ref} or bash({ mode: "raw" })]`;
}
