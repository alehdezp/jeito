#!/usr/bin/env node
// Builds this checkout into a new prepared release beside the active one and,
// with --activate, swaps Pi's user-global registration from the active
// release to the new one. It automates docs/setup.md "Stage, verify, and adopt
// a prepared version"; the previous release stays on disk for rollback.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const extensionRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const releasesRoot = path.join(os.homedir(), ".local/share/jeito/codeweave-pi/releases");
const settingsDir = process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi/agent");
const settingsPath = path.join(settingsDir, "settings.json");
const releaseKey = `${process.platform}-${process.arch}`;
const usage = "usage: node scripts/local-release.mjs [--name <label>] [--activate] [--prune]";

function run(command, args, cwd, label, { capture = false } = {}) {
  console.log(`\n▶ ${label}`);
  const child = spawnSync(command, args, { cwd, encoding: "utf8", stdio: capture ? "pipe" : "inherit", timeout: 40 * 60_000, maxBuffer: 64 * 1024 * 1024 });
  if (child.status === 0 && !child.error) return capture ? child.stdout : "";
  const detail = String(child.stderr || child.stdout || child.error?.message || `exit ${child.status}`).trim().slice(-3000);
  throw new Error(`${label} failed${detail ? `:\n${detail}` : ""}`);
}

function lastJson(output) {
  const line = output.trim().split("\n").reverse().find(row => row.startsWith("{"));
  return line ? JSON.parse(line) : {};
}

function parseArgs(argv) {
  const options = { name: undefined, activate: false, prune: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--activate") options.activate = true;
    else if (argv[i] === "--prune") options.prune = true;
    else if (argv[i] === "--name" && /^[A-Za-z0-9._-]+$/.test(argv[i + 1] ?? "")) options.name = argv[++i];
    else throw new Error(usage);
  }
  return options;
}

// Local package entries are stored relative to the settings directory.
function packageSources() {
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  return (settings.packages ?? []).map(entry => (typeof entry === "string" ? entry : entry?.source)).filter(Boolean);
}

function releaseOf(source) {
  if (/^(git|npm|https?):/.test(source)) return undefined;
  const resolved = path.resolve(settingsDir, source.replace(/^~(?=\/)/, os.homedir()));
  const relative = path.relative(releasesRoot, resolved);
  return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? { source, root: resolved, name: relative.split(path.sep)[0] } : undefined;
}

function activeRelease() {
  const active = packageSources().map(releaseOf).filter(Boolean);
  if (active.length > 1) throw new Error(`More than one codeweave-pi release is registered (${active.map(item => item.name).join(", ")}); resolve that with /skill:jeito-setup first.`);
  return active[0];
}

function newestMtime(dir, pattern) {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) newest = Math.max(newest, newestMtime(full, pattern));
    else if (pattern.test(entry.name)) newest = Math.max(newest, statSync(full).mtimeMs);
  }
  return newest;
}

// The package step copies the checkout's built addon; it does not compile Rust.
function staleNativeWarning() {
  const crate = path.join(extensionRoot, "native/pi-nav");
  const addon = path.join(crate, "native", `pi_nav.${releaseKey}.node`);
  if (!existsSync(addon)) return `missing ${addon}; run npm run pi-nav:build first`;
  const sources = Math.max(newestMtime(path.join(crate, "src"), /\.rs$/), statSync(path.join(crate, "Cargo.toml")).mtimeMs, statSync(path.join(crate, "Cargo.lock")).mtimeMs);
  return sources > statSync(addon).mtimeMs ? "pi-nav Rust sources are newer than the built addon; this release ships the older addon (run npm run pi-nav:build first if that is not intended)" : undefined;
}

function sha256(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

// A running Pi process that loaded a release maps its native addon.
function inUse(root) {
  const addon = path.join(root, "native/pi-nav/native", `pi_nav.${releaseKey}.node`);
  if (!existsSync(addon)) return false;
  return spawnSync("lsof", ["-t", addon], { encoding: "utf8" }).stdout.trim() !== "";
}

function prune(keep) {
  for (const name of readdirSync(releasesRoot)) {
    if (keep.has(name)) continue;
    const dir = path.join(releasesRoot, name);
    if (inUse(path.join(dir, "jeito-codeweave-pi"))) console.log(`kept ${name}: a running Pi process still uses it (restart those sessions, then prune again)`);
    else {
      rmSync(dir, { recursive: true, force: true });
      console.log(`removed ${name}`);
    }
  }
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.prune && !options.activate && !options.name) {
    const active = activeRelease();
    if (!active) throw new Error("No active release found to keep.");
    console.log(`Pruning inactive releases (keeping active: ${active.name})...`);
    prune(new Set([active.name]));
    return;
  }
  if (!path.relative(releasesRoot, extensionRoot).startsWith("..")) throw new Error("Run this from the development checkout, not from an installed release.");
  const previous = activeRelease();
  const warning = staleNativeWarning();
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 13);
  const name = options.name ?? `local-${stamp}`;
  const destination = path.join(releasesRoot, name);
  if (existsSync(destination)) throw new Error(`${destination} already exists; choose another --name.`);
  if (!previous) throw new Error("No registered codeweave-pi release supplies the CodeGraph grammars and code model; follow docs/setup.md for a first installation.");
  if (warning) console.warn(`⚠ ${warning}`);

  const { archive, sidecar } = lastJson(run(process.execPath, ["scripts/pi-nav-build.mjs", "package", "--development", "--json"], extensionRoot, "Package the release", { capture: true }));
  if (!archive || sha256(archive) !== readFileSync(sidecar, "utf8").split(/\s+/)[0]) throw new Error("Packaged archive is missing or does not match its checksum.");
  mkdirSync(destination, { recursive: true });
  run("tar", ["-xzf", archive, "-C", destination], extensionRoot, `Extract to ${destination}`);
  const root = path.join(destination, "jeito-codeweave-pi");
  run(process.execPath, ["scripts/pi-nav-build.mjs", "check-core", "--json"], root, "Verify Core", { capture: true });
  console.log(`\n✔ Release ${name} is staged and verified at ${root}`);

  if (!options.activate) {
    console.log(`Not activated. To switch Pi to it: cd ${settingsDir} && pi remove ${previous.source} && node ${root}/scripts/install-from-checkout.mjs`);
    if (options.prune) prune(new Set([name, previous.name]));
    return;
  }

  const before = packageSources();
  const backup = `${settingsPath}.bak-codeweave-${stamp}`;
  copyFileSync(settingsPath, backup);
  run("pi", ["remove", previous.source], settingsDir, `Unregister ${previous.name}`);
  try {
    run(process.execPath, ["scripts/install-from-checkout.mjs"], root, `Register ${name}`);
  } catch (error) {
    run("pi", ["install", previous.root], settingsDir, `Restore ${previous.name}`);
    throw error;
  }
  const after = packageSources();
  const swapped = after.filter(source => !before.includes(source));
  const dropped = before.filter(source => !after.includes(source));
  if (swapped.length !== 1 || releaseOf(swapped[0])?.root !== root || dropped.length !== 1 || dropped[0] !== previous.source) {
    throw new Error(`Registration changed more than the codeweave-pi entry (added ${JSON.stringify(swapped)}, removed ${JSON.stringify(dropped)}); compare with ${backup}.`);
  }
  console.log(`\n✔ Pi now loads ${name} (was ${previous.name}). Settings backup: ${backup}`);
  console.log("Restart Pi sessions to load it; running sessions keep the release they started with.");
  console.log(`Rollback: cd ${settingsDir} && pi remove ${swapped[0]} && node ${previous.root}/scripts/install-from-checkout.mjs`);
  if (options.prune) prune(new Set([name, previous.name]));
}

try {
  main();
} catch (error) {
  console.error(`\n✖ ${error.message}`);
  process.exitCode = 1;
}
