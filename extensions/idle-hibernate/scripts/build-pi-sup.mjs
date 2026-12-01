#!/usr/bin/env node
/**
 * Best-effort native build script for `pi-sup` (POSIX/macOS idle-hibernation supervisor).
 * Compiles `native/pi-sup.c` into `bin/pi-sup` using `cc -O2`.
 * Always exits 0 if unsupported platform or no C compiler is available so `npm install`
 * never fails on minimal or Windows environments.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const EXT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = join(EXT_ROOT, "native", "pi-sup.c");
const BIN_DIR = join(EXT_ROOT, "bin");
const OUT = join(BIN_DIR, "pi-sup");

export function buildPiSup({ outPath = OUT, silent = false } = {}) {
  if (process.platform === "win32") {
    if (!silent) console.log("[idle-hibernate] skipping native pi-sup build on win32");
    return { ok: false, skipped: true, reason: "unsupported-platform", outPath };
  }
  if (!existsSync(SRC)) {
    if (!silent) console.error(`[idle-hibernate] missing source: ${SRC}`);
    return { ok: false, skipped: true, reason: "missing-source", outPath };
  }

  const cc = process.env.CC || "cc";
  const check = spawnSync(cc, ["--version"], { encoding: "utf8" });
  if (check.error || check.status !== 0) {
    if (!silent) console.log(`[idle-hibernate] C compiler (${cc}) unavailable; skipping optional pi-sup build`);
    return { ok: false, skipped: true, reason: "no-compiler", outPath };
  }

  mkdirSync(dirname(outPath), { recursive: true });
  const res = spawnSync(cc, ["-O2", "-Wall", "-Wextra", "-o", outPath, SRC], {
    encoding: "utf8",
  });
  if (res.status !== 0) {
    if (!silent) {
      console.warn(`[idle-hibernate] optional pi-sup build failed (non-fatal): ${(res.stderr || res.stdout || "").trim()}`);
    }
    return { ok: false, skipped: false, reason: "compile-failed", stderr: res.stderr, outPath };
  }
  try {
    chmodSync(outPath, 0o755);
  } catch {
    // ignore chmod failures on restricted filesystems
  }
  if (!silent) console.log(`[idle-hibernate] built ${outPath}`);
  return { ok: true, skipped: false, outPath };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildPiSup();
  process.exit(0);
}
