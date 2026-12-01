#!/usr/bin/env node
// Strictly opt-in Track 2 companion stack installer for jeito (--dry-run default).
// Never invoked automatically by `npm install` or `scripts/activate-live.mjs`.
//
// Usage:
//   node scripts/setup-companion-stack.mjs [--dry-run] [--apply]
//     [--agent-dir <dir>] [--bili-config <path>]
//     [--no-herdr] [--no-egm] [--with-themes] [--json]

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
export const REPO_ROOT = resolve(dirname(SCRIPT_PATH), "..");

export const CORE_COMPANION_PACKAGES = [
  "npm:billion-context@https://github.com/alehdezp/billion-context/releases/download/v0.1.218-jeito.1/billion-context-0.1.218-jeito.1.tgz",
  "npm:pi-cache-optimizer@2.10.4",
  "npm:pi-context-view@0.8.1",
];
export const HERDR_PACKAGE = "npm:pi-herdr-agents@3.5.0";
export const THEME_PACKAGES = [
  "npm:pi-theme-picker@0.1.2",
  "npm:@victor-software-house/pi-curated-themes",
];
export const EGM_REPO_URL = "https://github.com/google/elephant-goldfish-model.git";
const MODEL_ROUTING_MARKER = "<!-- section: user:model-routing -->";

function atomicWriteFile(targetPath, data, mode) {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  writeFileSync(tmpPath, data, mode !== undefined ? { mode } : undefined);
  renameSync(tmpPath, targetPath);
  if (mode !== undefined) chmodSync(targetPath, mode);
}

export function resolveBiliConfigPath(options = {}) {
  if (options.biliConfigPath) return resolve(options.biliConfigPath);
  const env = options.env ?? process.env;
  const xdgConfig = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.trim().length > 0
    ? resolve(env.XDG_CONFIG_HOME)
    : join(homedir(), ".config");
  const configDir = join(xdgConfig, "billion-context");
  const ref = env.BILI_CONFIG_FILE?.trim();
  if (ref) {
    if (isAbsolute(ref) || ref.includes("/") || ref.includes("\\")) return resolve(ref);
    return join(configDir, `${ref}.json`);
  }
  return join(configDir, "billion-context.json");
}

/**
 * Merge `pi.subagents.enabled = false` into `billion-context.json` while preserving all
 * existing keys. Uses billion-context@0.1.216's canonical `pi.subagents` config (instead of
 * deprecated `acp.json`) so neither `[billion-context-pi-subagents]` nor deprecation stderr fires.
 */
export function mergeBiliSubagentsConfig(existingRaw) {
  let base = {};
  if (typeof existingRaw === "string" && existingRaw.trim().length > 0) {
    const parsed = JSON.parse(existingRaw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Existing billion-context.json top-level value must be a JSON object");
    }
    base = parsed;
  }
  const existingPi = base.pi && typeof base.pi === "object" && !Array.isArray(base.pi) ? base.pi : {};
  const existingSubagents = existingPi.subagents && typeof existingPi.subagents === "object" && !Array.isArray(existingPi.subagents)
    ? existingPi.subagents
    : {};
  const alreadyDisabled = existingPi.subagents === false || existingSubagents.enabled === false;
  const next = alreadyDisabled
    ? base
    : {
      ...base,
      pi: {
        ...existingPi,
        subagents: {
          ...existingSubagents,
          enabled: false,
        },
      },
    };
  const nextText = `${JSON.stringify(next, null, 2)}\n`;
  const changed = !alreadyDisabled || existingRaw === undefined;
  return { changed, text: nextText, parsed: next };
}

export function extractModelRoutingStarter(exampleMarkdown) {
  const start = exampleMarkdown.indexOf(MODEL_ROUTING_MARKER);
  if (start === -1) {
    throw new Error(`Starter example missing ${MODEL_ROUTING_MARKER}`);
  }
  const afterMarker = start + MODEL_ROUTING_MARKER.length;
  const nextSection = exampleMarkdown.indexOf("<!-- section:", afterMarker);
  const body = (nextSection === -1 ? exampleMarkdown.slice(afterMarker) : exampleMarkdown.slice(afterMarker, nextSection)).trim();
  return [
    MODEL_ROUTING_MARKER,
    "",
    "<!--",
    "Starter template copied from config/user-sections.example.md.",
    "Uncomment and edit to match your configured provider/model IDs:",
    "",
    body,
    "-->",
  ].join("\n");
}

export function mergeAppendSystemModelRouting(existingText, starterBlock) {
  if (typeof existingText === "string" && existingText.includes(MODEL_ROUTING_MARKER)) {
    return { changed: false, action: "preserve-existing", text: existingText };
  }
  if (typeof existingText !== "string" || existingText.trim().length === 0) {
    return { changed: true, action: "create-starter", text: `${starterBlock}\n` };
  }
  const trimmed = existingText.replace(/\s+$/, "");
  return { changed: true, action: "append-starter", text: `${trimmed}\n\n${starterBlock}\n` };
}

export function planCompanionStack(options = {}) {
  const repoRoot = resolve(options.repoRoot ?? REPO_ROOT);
  const agentDir = resolve(options.agentDir ?? join(homedir(), ".pi", "agent"));
  const herdr = options.herdr !== false;
  const egm = options.egm !== false;
  const withThemes = Boolean(options.withThemes);
  const biliConfigPath = resolveBiliConfigPath(options);

  const packages = [
    ...CORE_COMPANION_PACKAGES,
    ...(herdr ? [HERDR_PACKAGE] : []),
    ...(withThemes ? THEME_PACKAGES : []),
  ];

  const biliExisted = existsSync(biliConfigPath);
  const biliExistingRaw = biliExisted ? readFileSync(biliConfigPath, "utf8") : undefined;
  const biliMerge = herdr
    ? mergeBiliSubagentsConfig(biliExistingRaw)
    : { changed: false, text: biliExistingRaw };
  const biliAction = !herdr
    ? "skipped"
    : !biliExisted
      ? "create"
      : biliMerge.changed
        ? "update"
        : "unchanged";

  const egmRepoDir = join(agentDir, "repos", "elephant-goldfish-model");
  const skillsDir = join(agentDir, "skills");
  const egmAction = !egm
    ? "skipped"
    : existsSync(join(egmRepoDir, ".git"))
      ? "update-and-link"
      : "clone-and-link";

  const appendSystemPath = join(agentDir, "APPEND_SYSTEM.md");
  const appendExisted = existsSync(appendSystemPath);
  const appendExistingText = appendExisted ? readFileSync(appendSystemPath, "utf8") : undefined;
  const exampleMarkdown = readFileSync(join(repoRoot, "config", "user-sections.example.md"), "utf8");
  const starterBlock = extractModelRoutingStarter(exampleMarkdown);
  const appendMerge = mergeAppendSystemModelRouting(appendExistingText, starterBlock);

  return {
    mode: "dry-run",
    repoRoot,
    agentDir,
    options: { herdr, egm, withThemes },
    packages,
    biliSubagentsConfig: {
      enabled: herdr,
      path: biliConfigPath,
      existed: biliExisted,
      action: biliAction,
      changed: biliMerge.changed,
      setting: herdr ? { pi: { subagents: { enabled: false } } } : null,
    },
    egm: {
      enabled: egm,
      repoUrl: EGM_REPO_URL,
      repoDir: egmRepoDir,
      skillsDir,
      action: egmAction,
    },
    appendSystem: {
      path: appendSystemPath,
      existed: appendExisted,
      action: appendMerge.action,
      changed: appendMerge.changed,
    },
    payloads: {
      biliConfigText: biliMerge.text,
      appendSystemText: appendMerge.text,
    },
  };
}

function defaultRunCommand(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { encoding: "utf8", ...opts });
  return {
    status: res.status ?? (res.error ? 1 : 0),
    stdout: String(res.stdout ?? ""),
    stderr: String(res.stderr ?? (res.error ? res.error.message : "")),
  };
}

function ensureSuccess(res, label) {
  if (res.status !== 0) {
    throw new Error(`${label} failed (exit ${res.status}): ${(res.stderr || res.stdout).trim()}`);
  }
}

function symlinkEgmSkills(egmRepoDir, skillsDir) {
  const srcSkillsDir = join(egmRepoDir, "skills");
  if (!existsSync(srcSkillsDir)) return [];
  mkdirSync(skillsDir, { recursive: true });
  const linked = [];
  for (const entry of readdirSync(srcSkillsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith("egm-")) continue;
    const srcPath = join(srcSkillsDir, entry.name);
    const destPath = join(skillsDir, entry.name);
    let exists = false;
    try {
      const st = lstatSync(destPath);
      exists = true;
      if (st.isSymbolicLink()) {
        if (readlinkSync(destPath) === srcPath) {
          linked.push({ name: entry.name, target: srcPath, status: "unchanged" });
          continue;
        }
        unlinkSync(destPath);
        exists = false;
      } else {
        linked.push({ name: entry.name, target: srcPath, status: "skipped-non-symlink" });
        continue;
      }
    } catch {}
    if (!exists) {
      symlinkSync(srcPath, destPath, "dir");
      linked.push({ name: entry.name, target: srcPath, status: "linked" });
    }
  }
  return linked;
}

export function applyCompanionStack(options = {}) {
  const plan = planCompanionStack(options);
  const runCommand = typeof options.runCommand === "function" ? options.runCommand : defaultRunCommand;
  const timestamp = options.timestamp ?? new Date().toISOString().replace(/[:.]/g, "-");
  const backupDir = join(plan.agentDir, "backups", `companion-stack-${timestamp}`);
  const backups = [];
  const commands = [];

  const backupIfExists = (filePath, backupName, mode) => {
    if (!existsSync(filePath)) return;
    mkdirSync(backupDir, { recursive: true });
    const dest = join(backupDir, backupName);
    writeFileSync(dest, readFileSync(filePath), mode !== undefined ? { mode } : undefined);
    backups.push({ source: filePath, backup: dest });
  };

  // 1. Install selected companion Pi packages via `pi install`.
  for (const pkg of plan.packages) {
    const args = ["install", pkg];
    const res = runCommand("pi", args, { cwd: plan.agentDir });
    commands.push({ cmd: "pi", args, status: res.status });
    ensureSuccess(res, `pi install ${pkg}`);
  }

  // 2. Configure billion-context.json (pi.subagents.enabled = false) when billion-context + pi-herdr-agents coexist.
  if (plan.biliSubagentsConfig.enabled && plan.biliSubagentsConfig.changed) {
    backupIfExists(plan.biliSubagentsConfig.path, "billion-context.json", 0o600);
    atomicWriteFile(plan.biliSubagentsConfig.path, plan.payloads.biliConfigText, 0o600);
  }

  // 3. Install google/elephant-goldfish-model (egm-* skills) into <agentDir>/skills/.
  let egmLinks = [];
  if (plan.egm.enabled) {
    mkdirSync(dirname(plan.egm.repoDir), { recursive: true });
    if (plan.egm.action === "update-and-link") {
      const args = ["-C", plan.egm.repoDir, "pull", "--ff-only"];
      const res = runCommand("git", args);
      commands.push({ cmd: "git", args, status: res.status });
      ensureSuccess(res, "git pull elephant-goldfish-model");
    } else {
      const args = ["clone", "--depth", "1", plan.egm.repoUrl, plan.egm.repoDir];
      const res = runCommand("git", args);
      commands.push({ cmd: "git", args, status: res.status });
      ensureSuccess(res, "git clone elephant-goldfish-model");
    }
    egmLinks = symlinkEgmSkills(plan.egm.repoDir, plan.egm.skillsDir);
  }

  // 4. Append commented starter user:model-routing section to APPEND_SYSTEM.md if absent.
  if (plan.appendSystem.changed) {
    backupIfExists(plan.appendSystem.path, "APPEND_SYSTEM.md");
    atomicWriteFile(plan.appendSystem.path, plan.payloads.appendSystemText);
  }

  return {
    ...plan,
    mode: "apply",
    backupDir: backups.length > 0 ? backupDir : null,
    backups,
    commands,
    egmLinks,
  };
}

function parseCliArgs(argv) {
  const opts = {
    apply: false,
    json: false,
    herdr: true,
    egm: true,
    withThemes: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") opts.apply = false;
    else if (arg === "--apply") opts.apply = true;
    else if (arg === "--no-herdr") opts.herdr = false;
    else if (arg === "--no-egm") opts.egm = false;
    else if (arg === "--with-themes") opts.withThemes = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--agent-dir") {
      opts.agentDir = argv[++i];
      if (!opts.agentDir) throw new Error("--agent-dir requires a value");
    } else if (arg === "--bili-config") {
      opts.biliConfigPath = argv[++i];
      if (!opts.biliConfigPath) throw new Error("--bili-config requires a value");
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }
  return opts;
}

function formatSummary(result) {
  const { payloads: _payloads, ...pub } = result;
  const lines = [
    `jeito companion stack (${pub.mode})`,
    `  agentDir:   ${pub.agentDir}`,
    `  packages:   ${pub.packages.join(", ")}`,
    `  biliConfig: ${pub.biliSubagentsConfig.action} (${pub.biliSubagentsConfig.path})`,
    `  egm:        ${pub.egm.action} (${pub.egm.repoDir} -> ${pub.egm.skillsDir})`,
    `  prompt:     ${pub.appendSystem.action} (${pub.appendSystem.path})`,
  ];
  if (pub.mode === "dry-run") {
    lines.push("  (preview only — re-run with --apply to install and write config)");
  }
  return `${lines.join("\n")}\n`;
}

if (process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      process.stdout.write(
        "Usage: node scripts/setup-companion-stack.mjs [--dry-run | --apply] [--agent-dir <dir>] [--bili-config <path>] [--no-herdr] [--no-egm] [--with-themes] [--json]\n",
      );
      process.exit(0);
    }
    const result = opts.apply ? applyCompanionStack(opts) : planCompanionStack(opts);
    const { payloads: _payloads, ...pub } = result;
    process.stdout.write(opts.json ? `${JSON.stringify(pub, null, 2)}\n` : formatSummary(result));
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
