#!/usr/bin/env node
/**
 * Read-only environment & runtime diagnostics for jeito (<1s, zero secret values).
 * Usage: node scripts/jeito-doctor.mjs [--json]
 */
import { accessSync, constants as fsConstants, existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function resolveAgentDir(env = process.env) {
  const configured = env.PI_CODING_AGENT_DIR?.trim();
  return configured ? resolve(configured) : join(homedir(), ".pi", "agent");
}

function findOnPath(binName, env = process.env) {
  const rawPath = env.PATH ?? "";
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of rawPath.split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = join(dir, `${binName}${ext}`);
      try {
        accessSync(candidate, fsConstants.X_OK);
        return candidate;
      } catch {
        // continue scanning PATH
      }
    }
  }
  return null;
}

function checkNodeVersion(versionStr = process.versions.node) {
  const [major = 0, minor = 0, patch = 0] = versionStr.split(".").map((n) => Number.parseInt(n, 10));
  const supportsStripTypes = major > 22 || (major === 22 && minor >= 6);
  const meetsRecommended = (major === 22 && minor >= 19) || major >= 24;
  if (!supportsStripTypes) {
    return {
      id: "node",
      status: "fail",
      summary: `v${versionStr} (< 22.6; lacks --experimental-strip-types)`,
      hint: "Upgrade to Node >=22.19 (22.x) or >=24.",
    };
  }
  if (major === 23) {
    return {
      id: "node",
      status: "warn",
      summary: `v${versionStr} (--experimental-strip-types ok, but Node 23 lacks SQLite APIs required by codeweave-pi)`,
      hint: "Switch to Node 22.19+ or Node 24+.",
    };
  }
  if (!meetsRecommended) {
    return {
      id: "node",
      status: "warn",
      summary: `v${versionStr} (>=22.6 strip-types ok; recommended >=22.19 or >=24)`,
      hint: "Upgrade to Node 22.19+ or 24+ for full engine compatibility.",
    };
  }
  return {
    id: "node",
    status: "ok",
    summary: `v${versionStr} (${process.allowedNodeEnvironmentFlags.has("--experimental-transform-types") ? "--experimental-transform-types" : "--experimental-strip-types"} supported)`,
  };
}

function checkPiNav(repoRoot = REPO_ROOT) {
  const targetKey = `${process.platform}-${process.arch}`;
  const codeweaveRoot = join(repoRoot, "extensions", "codeweave-pi");
  const artifactsPath = join(codeweaveRoot, "native", "pi-nav", "artifacts.json");
  if (!existsSync(artifactsPath)) {
    return {
      id: "pi-nav",
      status: "warn",
      summary: `artifacts.json missing for ${targetKey}`,
      hint: "Run `npm --prefix extensions/codeweave-pi run pi-nav:build` (requires Rust/cargo).",
    };
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(artifactsPath, "utf8"));
  } catch (err) {
    return {
      id: "pi-nav",
      status: "fail",
      summary: `invalid artifacts.json (${err instanceof Error ? err.message : String(err)})`,
    };
  }
  const entry = manifest?.targets?.[targetKey];
  if (!entry) {
    const supported = Object.keys(manifest?.targets ?? {}).join(", ") || "none";
    const hasCargo = Boolean(findOnPath("cargo"));
    return {
      id: "pi-nav",
      status: "warn",
      summary: `no prebuilt binary for ${targetKey} (prebuilt: ${supported})`,
      hint: hasCargo
        ? "Build locally with `npm --prefix extensions/codeweave-pi run pi-nav:build`."
        : "Install Rust (`cargo`) and run `npm --prefix extensions/codeweave-pi run pi-nav:build`.",
    };
  }
  const addonRel = entry?.addon?.path;
  const cliRel = entry?.cli?.path;
  const addonPath = addonRel ? join(codeweaveRoot, addonRel) : null;
  const cliPath = cliRel ? join(codeweaveRoot, cliRel) : null;
  const addonExists = Boolean(addonPath && existsSync(addonPath));
  const cliExists = Boolean(cliPath && existsSync(cliPath));

  let addonLoadable = false;
  let loadError = null;
  if (addonExists) {
    try {
      const req = createRequire(import.meta.url);
      const loaded = req(addonPath);
      addonLoadable = Boolean(loaded && typeof loaded === "object");
    } catch (err) {
      loadError = err instanceof Error ? err.message.split("\n")[0] : String(err);
    }
  }

  if (addonLoadable) {
    return {
      id: "pi-nav",
      status: "ok",
      summary: `${targetKey} addon loaded${cliExists ? " + CLI present" : ""}`,
    };
  }
  if (cliExists) {
    return {
      id: "pi-nav",
      status: "warn",
      summary: `${targetKey} CLI present, addon ${addonExists ? `failed to load (${loadError})` : "missing"}`,
      hint: "Rebuild native addon with `npm --prefix extensions/codeweave-pi run pi-nav:build`.",
    };
  }
  return {
    id: "pi-nav",
    status: "warn",
    summary: `${targetKey} declared in artifacts.json but binaries are missing`,
    hint: "Run `npm --prefix extensions/codeweave-pi run pi-nav:build` (requires Rust/cargo).",
  };
}

async function checkLeanCtx(repoRoot = REPO_ROOT) {
  const runtimeModPath = join(repoRoot, "extensions", "shell", "lean-ctx-runtime.mjs");
  if (!existsSync(runtimeModPath)) {
    return { id: "shell-leanctx", status: "warn", summary: "lean-ctx-runtime.mjs not found" };
  }
  try {
    const mod = await import(runtimeModPath);
    const inspected = typeof mod.inspectLeanCtxRuntime === "function" ? mod.inspectLeanCtxRuntime() : null;
    if (inspected?.ready) {
      return {
        id: "shell-leanctx",
        status: "ok",
        summary: `ready (${inspected.version ?? mod.LEAN_CTX_VERSION} · ${inspected.target ?? mod.leanCtxTarget?.() ?? "host"})`,
      };
    }
    const paths = mod.leanCtxPaths?.();
    const hasBinary = Boolean(paths?.binary && existsSync(paths.binary));
    const hasReady = Boolean(paths?.ready && existsSync(paths.ready));
    if (hasBinary && hasReady) {
      return {
        id: "shell-leanctx",
        status: "ok",
        summary: `runtime present (${mod.LEAN_CTX_VERSION ?? "installed"})`,
      };
    }
    return {
      id: "shell-leanctx",
      status: "warn",
      summary: inspected?.reason
        ? `not prepared (${inspected.reason}); shell falls back to raw capture`
        : "runtime not yet prepared; shell falls back to raw capture",
      hint: "Run `npm --prefix extensions/shell run postinstall` (or install lean-ctx) to enable lean output compression.",
    };
  } catch (err) {
    return {
      id: "shell-leanctx",
      status: "warn",
      summary: `could not inspect (${err instanceof Error ? err.message : String(err)})`,
    };
  }
}

function listSkillDirs(dir) {
  if (!dir || !existsSync(dir)) return [];
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((ent) => ent.isDirectory() || ent.isSymbolicLink())
      .filter((ent) => existsSync(join(dir, ent.name, "SKILL.md")))
      .map((ent) => ent.name);
  } catch {
    return [];
  }
}

function checkSkillConflicts(repoRoot = REPO_ROOT, env = process.env) {
  const agentDir = resolveAgentDir(env);
  const sources = [
    { label: "repo:skills", dir: join(repoRoot, "skills") },
    { label: "repo:.agents/skills", dir: join(repoRoot, ".agents", "skills") },
    { label: "~/.agents/skills", dir: join(homedir(), ".agents", "skills") },
    { label: "agentDir/skills", dir: join(agentDir, "skills") },
  ];
  const extDir = join(repoRoot, "extensions");
  if (existsSync(extDir)) {
    for (const ent of readdirSync(extDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const extSkills = join(extDir, ent.name, "skills");
      if (existsSync(extSkills)) sources.push({ label: `ext:${ent.name}`, dir: extSkills });
    }
  }

  const owners = new Map();
  for (const src of sources) {
    for (const skillName of listSkillDirs(src.dir)) {
      const list = owners.get(skillName) ?? [];
      list.push(src.label);
      owners.set(skillName, list);
    }
  }
  const conflicts = [...owners.entries()]
    .filter(([, where]) => where.length > 1)
    .map(([name, where]) => `${name} (${where.join(" vs ")})`);

  if (conflicts.length > 0) {
    return {
      id: "skills",
      status: "warn",
      summary: `${conflicts.length} potential skill conflict(s): ${conflicts.slice(0, 5).join("; ")}${conflicts.length > 5 ? ", …" : ""}`,
      hint: "Keep one owner per skill name across ~/.agents/skills, ~/.pi/agent/skills, and package pi.skills.",
    };
  }
  const repoLegacyExists = existsSync(join(repoRoot, ".agents", "skills"));
  if (repoLegacyExists) {
    return {
      id: "skills",
      status: "warn",
      summary: "legacy repo .agents/skills directory still exists",
      hint: "Move repo skills into ./skills so Pi 1.6+ native .agents/skills discovery cannot collide with pi.skills.",
    };
  }
  return {
    id: "skills",
    status: "ok",
    summary: `0 conflicts across ${owners.size} discovered skill(s)`,
  };
}

function readConfiguredWebProviders(agentDir) {
  const webYamlPath = join(agentDir, "web.yaml");
  if (!existsSync(webYamlPath)) return [];
  try {
    const raw = readFileSync(webYamlPath, "utf8");
    const found = [];
    for (const provider of ["exa", "tavily", "serper", "linkup", "openrouter", "deepseek"]) {
      const re = new RegExp(`^\\s*${provider}:[\\s\\S]{0,200}?(?:apiKey|api_key)\\s*:\\s*\\S+`, "m");
      if (re.test(raw)) found.push(provider);
    }
    return found;
  } catch {
    return [];
  }
}

function checkCliAndOptional(env = process.env) {
  const agentDir = resolveAgentDir(env);
  const cliBins = ["rg", "git", "gh", "pi", "webclaw"];
  const cliFound = [];
  const cliMissing = [];
  for (const bin of cliBins) {
    if (findOnPath(bin, env)) cliFound.push(bin);
    else cliMissing.push(bin);
  }

  const hasOpenRouter = Boolean(env.OPENROUTER_API_KEY?.trim());
  const webEnvNames = ["EXA_API_KEY", "TAVILY_API_KEY", "SERPER_API_KEY", "LINKUP_API_KEY", "DEEPSEEK_API_KEY"];
  const webEnvSet = webEnvNames.filter((k) => Boolean(env[k]?.trim()));
  const webYamlProviders = readConfiguredWebProviders(agentDir);

  const companions = [];
  const settingsPath = join(agentDir, "settings.json");
  let settingsText = "";
  if (existsSync(settingsPath)) {
    try { settingsText = readFileSync(settingsPath, "utf8"); } catch {}
  }
  if (/billion-context/i.test(settingsText)) companions.push("billion-context");
  if (/pi-herdr-agents/i.test(settingsText)) companions.push("pi-herdr-agents");
  if (existsSync(join(agentDir, "skills", "egm-review", "SKILL.md"))) companions.push("egm-review");

  const findLspBin = (name) => findOnPath(name, env) || (existsSync(join(homedir(), ".local", "bin", name)) ? join(homedir(), ".local", "bin", name) : null);
  const hasTsrs = Boolean(findLspBin("tsrs"));
  const hasTy = Boolean(findLspBin("ty"));
  const hasTsls = Boolean(findLspBin("typescript-language-server"));
  const hasPyright = Boolean(findLspBin("pyright-langserver"));
  const nativeLspFound = [...(hasTsrs ? ["tsrs (TS)"] : []), ...(hasTy ? ["ty (Python)"] : [])];
  const nativeLspHints = [
    ...(!hasTsrs ? ["npm i -g tsrs"] : []),
    ...(!hasTy ? ["uv tool install ty"] : []),
  ];
  const fallbackLspFound = [...(hasTsls ? ["typescript-language-server"] : []), ...(hasPyright ? ["pyright-langserver"] : [])];

  return [
    {
      id: "cli-tools",
      status: cliMissing.includes("git") ? "warn" : "ok",
      summary: `found: ${cliFound.join(", ") || "none"}${cliMissing.length ? ` · missing (optional): ${cliMissing.join(", ")}` : ""}`,
    },
    {
      id: "native-lsp",
      status: hasTsrs && hasTy ? "ok" : "opt",
      summary: nativeLspFound.length
        ? `native Rust LSPs: ${nativeLspFound.join(", ")}${fallbackLspFound.length ? ` · fallbacks: ${fallbackLspFound.join(", ")}` : ""}`
        : `using fallback LSPs (${fallbackLspFound.join(", ") || "none"}) — install native Rust LSPs for 10x speed & 3-6x less RAM`,
      ...(nativeLspHints.length ? { hint: `Optional fast native LSPs: ${nativeLspHints.join(" && ")}` } : {}),
    },
    {
      id: "s1-classifier",
      status: hasOpenRouter ? "ok" : "opt",
      summary: hasOpenRouter
        ? "OPENROUTER_API_KEY set (s1.* semantic triage ready)"
        : "OPENROUTER_API_KEY not set (optional; core works offline without it)",
    },
    {
      id: "web-providers",
      status: webEnvSet.length || webYamlProviders.length ? "ok" : "opt",
      summary: webEnvSet.length || webYamlProviders.length
        ? `configured via ${[
            ...(webEnvSet.length ? [`env(${webEnvSet.join(", ")})`] : []),
            ...(webYamlProviders.length ? [`web.yaml(${webYamlProviders.join(", ")})`] : []),
          ].join(" + ")}`
        : "no web provider API keys set (optional; local fetch works without keys)",
    },
    {
      id: "companions",
      status: "opt",
      summary: companions.length
        ? `detected: ${companions.join(", ")}`
        : "none detected (Track-1 core needs zero optional companions)",
    },
  ];
}

export async function runDoctor(opts = {}) {
  const started = performance.now();
  const repoRoot = opts.repoRoot ?? REPO_ROOT;
  const env = opts.env ?? process.env;
  const checks = [
    checkNodeVersion(opts.nodeVersion),
    checkPiNav(repoRoot),
    await checkLeanCtx(repoRoot),
    checkSkillConflicts(repoRoot, env),
    ...checkCliAndOptional(env),
  ];
  const durationMs = Math.round(performance.now() - started);
  const failed = checks.filter((c) => c.status === "fail").length;
  const warned = checks.filter((c) => c.status === "warn").length;
  return {
    ok: failed === 0,
    platform: `${process.platform}-${process.arch}`,
    durationMs,
    failed,
    warned,
    checks,
  };
}

function formatTable(report) {
  const badge = { ok: "[OK]  ", warn: "[WARN]", fail: "[FAIL]", opt: "[OPT] " };
  const lines = [
    `jeito doctor (${report.platform} · ${report.durationMs}ms · read-only)`,
    "─".repeat(72),
  ];
  for (const check of report.checks) {
    lines.push(`${badge[check.status] ?? "[INFO]"} ${check.id.padEnd(15)} ${check.summary}`);
    if (check.hint) lines.push(`       ${"".padEnd(15)} ↳ ${check.hint}`);
  }
  lines.push("─".repeat(72));
  lines.push(
    report.ok
      ? `Status: READY (${report.warned} warning(s), 0 hard failure(s))`
      : `Status: ACTION REQUIRED (${report.failed} hard failure(s), ${report.warned} warning(s))`,
  );
  return lines.join("\n");
}

const isDoctorMain = (() => {
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(import.meta.url);
  const argPath = resolve(process.argv[1]);
  if (argPath === selfPath) return true;
  try { return realpathSync(argPath) === realpathSync(selfPath); } catch { return false; }
})();
if (isDoctorMain) {
  const jsonMode = process.argv.includes("--json");
  const report = await runDoctor();
  console.log(jsonMode ? JSON.stringify(report, null, 2) : formatTable(report));
  if (!report.ok) process.exit(1);
}
